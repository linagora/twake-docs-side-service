import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { MalformedEventError, parseIncoming } from './envelope.ts'
import { createRouter } from './router.ts'

const silentLogger = pino({ level: 'silent' })

const event = (id: string, type = 'com.twake.docs.document.created.v1') => ({
  specversion: '1.0',
  id,
  source: 'twake://docs',
  type,
  time: '2026-11-24T10:00:00Z',
  twakeactor: 'alice',
  data: { id: 'A' }
})

describe('parseIncoming', () => {
  it('reads a CloudEvent, with its time', () => {
    const parsed = parseIncoming(event('e1'), { exchange: 'activity', routingKey: 'x' })
    expect(parsed).toMatchObject({ source: 'twake://docs', id: 'e1', actor: 'alice', time: '2026-11-24T10:00:00Z', payload: { id: 'A' } })
  })
  it('reads a platform message by its message id and routing key', () => {
    const parsed = parseIncoming({ twakeId: 'bob' }, { exchange: 'auth', routingKey: 'user.created', messageId: 'm1' })
    expect(parsed).toMatchObject({ source: 'amqp', id: 'm1', type: 'user.created' })
  })
  it('refuses a platform message without id', () => {
    expect(() => parseIncoming({}, { exchange: 'auth', routingKey: 'user.created' })).toThrow(MalformedEventError)
  })
})

describe('router', () => {
  it('runs the handler of every delivery, and tells the outcome', async () => {
    const seen: string[] = []
    const outcomes: string[] = []
    const router = createRouter(
      { 'com.twake.docs.document.created.v1': async (e) => void seen.push(e.id) },
      silentLogger,
      (_type, outcome) => void outcomes.push(outcome)
    )
    const props = { exchange: 'activity', routingKey: 'com.twake.docs.document.created.v1' }
    expect(await router.handle(event('e1'), props)).toBe('handled')
    // No inbox: a redelivery runs again, the handlers are idempotent
    expect(await router.handle(event('e1'), props)).toBe('handled')
    expect(await router.handle(event('e2', 'com.twake.docs.unknown.v1'), props)).toBe('unrouted')
    expect(seen).toEqual(['e1', 'e1'])
    expect(outcomes).toEqual(['handled', 'handled', 'unrouted'])
  })

  it('throws a failure back to the queue, and drops a malformed event', async () => {
    let attempts = 0
    const router = createRouter(
      {
        'com.twake.docs.document.created.v1': async () => {
          attempts++
          throw new Error('Docs is down')
        },
        'com.twake.docs.document.updated.v1': async () => {
          throw new MalformedEventError('bad payload')
        }
      },
      silentLogger
    )
    const props = { exchange: 'activity', routingKey: 'x' }
    await expect(router.handle(event('e1'), props)).rejects.toThrow('Docs is down')
    await expect(router.handle(event('e1'), props)).rejects.toThrow('Docs is down')
    expect(attempts).toBe(2)
    expect(await router.handle(event('e3', 'com.twake.docs.document.updated.v1'), props)).toBe('dropped')
    expect(await router.handle({ nope: true }, props)).toBe('dropped')
  })
})
