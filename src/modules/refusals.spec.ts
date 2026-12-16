import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import type { Incoming } from '../events/envelope.ts'
import { DRIVE } from '../events/topology.ts'
import { DocsError, type Docs, type EntryPoints } from '../product/port.ts'
import type { Pointers } from './pointers/reconcile.ts'
import { MAX_RELAUNCHES, RELAUNCH_DELAY_MS, RELAUNCH_MEMORY_MS, refusalRoutes } from './refusals.ts'

const logger = pino({ level: 'silent' })
const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service', batchSize: 200 }
const BOB = 'bob.example.net'

const setup = () => {
  let state: Record<string, EntryPoints> = { [BOB]: { workplace_fqdn: BOB, entry_points: [], others: ['doc-1'] } }
  let clock = 0
  const entryPoints = vi.fn(async () => state)
  const reconcile = vi.fn(async () => {})
  const docs = { entryPoints } as unknown as Docs
  const pointers = { reconcile, send: vi.fn(async () => {}) } as unknown as Pointers
  const { routes, counters } = refusalRoutes({ docs, pointers, options, logger, now: () => clock })
  let n = 0
  const event = (payload: Record<string, unknown> = {}) => {
    n++
    return {
      source: 't', id: `e${n}`, type: DRIVE.pointerRefused, time: '2126-11-28T10:00:00Z',
      payload: {
        app: options.app, mime: options.mime, reason: 'stale', at: '2126-11-28T10:00:00Z',
        command: { id: `c${n}`, op: 'remove', instance: BOB, external_id: 'doc-1', file_id: 'f1', as_of: `2126-11-28T09:59:${String(n).padStart(2, '0')}Z` },
        ...payload
      }
    } as Incoming
  }
  const handle = (e: Incoming) => routes[DRIVE.pointerRefused]!(e)
  /** The queue delivers again until the delay is past, as it does for a handler that throws */
  const refused = async (payload: Record<string, unknown> = {}) => {
    const e = event(payload)
    await expect(handle(e)).rejects.toThrow()
    clock += RELAUNCH_DELAY_MS
    await handle(e)
  }
  return {
    entryPoints, reconcile, counters, refused, handle, event,
    setState: (s: Record<string, EntryPoints>) => { state = s },
    tick: (ms: number) => { clock += ms }
  }
}

describe('a command the stack refused, read before a person placed the pointer', () => {
  it('is brought in step again from a new read of Docs, for the owner of the instance, once the moves under way are taken', async () => {
    const t = setup()
    const e = t.event()
    // A move of the person may still be on its way to Docs: nothing is read yet
    await expect(t.handle(e)).rejects.toThrow()
    expect(t.entryPoints).not.toHaveBeenCalled()
    t.tick(RELAUNCH_DELAY_MS)
    await t.handle(e)
    expect(t.entryPoints).toHaveBeenCalledWith([], 'doc-1', [BOB])
    expect(t.reconcile).toHaveBeenCalledWith([{ sub: null, instance: BOB, owner: true }], 'doc-1')
    expect(t.counters.relaunched).toBe(1)
  })

  it('of another service, of another mime or for another reason, is left alone', async () => {
    const t = setup()
    await t.handle(t.event({ app: 'grist-side-service' }))
    await t.handle(t.event({ mime: 'application/vnd.twake.grist' }))
    await t.handle(t.event({ reason: 'other' }))
    expect(t.reconcile).not.toHaveBeenCalled()
    expect(t.counters.ignored).toBe(3)
  })

  it('refused again while Docs says the same is not sent again', async () => {
    const t = setup()
    await t.refused()
    await t.refused()
    expect(t.reconcile).toHaveBeenCalledTimes(1)
    expect(t.counters.unchanged).toBe(1)
  })

  it('refused again after Docs changed is sent again, up to a bound checked before reading Docs', async () => {
    const t = setup()
    for (let i = 0; i < MAX_RELAUNCHES; i++) {
      t.setState({ [BOB]: { workplace_fqdn: BOB, entry_points: [], others: ['doc-1', `v${i}`] } })
      await t.refused()
    }
    expect(t.reconcile).toHaveBeenCalledTimes(MAX_RELAUNCHES)
    const reads = t.entryPoints.mock.calls.length
    await t.handle(t.event())
    expect(t.entryPoints).toHaveBeenCalledTimes(reads)
    expect(t.counters.bounded).toBe(1)
  })

  it('is sent again once its memory is past', async () => {
    const t = setup()
    await t.refused()
    t.tick(RELAUNCH_MEMORY_MS + 1)
    await t.refused()
    expect(t.reconcile).toHaveBeenCalledTimes(2)
  })

  it('whose relaunch fails is relaunched when the queue delivers it again', async () => {
    const t = setup()
    const e = t.event()
    await expect(t.handle(e)).rejects.toThrow()
    t.tick(RELAUNCH_DELAY_MS)
    t.reconcile.mockRejectedValueOnce(new Error('the stack is away'))
    await expect(t.handle(e)).rejects.toThrow('the stack is away')
    await t.handle(e)
    expect(t.reconcile).toHaveBeenCalledTimes(2)
    expect(t.counters.relaunched).toBe(1)
    expect(t.counters.unchanged).toBe(0)
  })

  it('of a document that is gone ends there', async () => {
    const t = setup()
    t.entryPoints.mockRejectedValue(new DocsError(404, 'gone', 'not_found', true))
    await t.refused()
    expect(t.reconcile).not.toHaveBeenCalled()
    expect(t.counters.gone).toBe(1)
  })
})
