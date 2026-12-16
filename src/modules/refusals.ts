import { z } from 'zod'
import type { Logger } from 'pino'
import { DRIVE } from '../events/topology.ts'
import type { Handler } from '../events/router.ts'
import { DocsError, type Docs } from '../product/port.ts'
import { parse } from './docs-events.ts'
import type { PointerOptions, Pointers } from './pointers/reconcile.ts'

/** How many times a document is brought in step again on one instance after a refusal, within the memory */
export const MAX_RELAUNCHES = 3
/** How long a relaunch is remembered: a refusal after it is a new one */
export const RELAUNCH_MEMORY_MS = 10 * 60 * 1000
/**
 * How long a refusal waits before Docs is read: the move of the person it follows may still be on its way to Docs,
 * delivered again for as long when Docs cannot prove it yet. The queue delivers the refusal again until then.
 */
export const RELAUNCH_DELAY_MS = 10_000

const refusal = z.object({
  app: z.string(),
  mime: z.string(),
  reason: z.string(),
  command: z.object({
    id: z.string().optional(),
    op: z.string(),
    instance: z.string().min(1),
    external_id: z.string().min(1),
    file_id: z.string().optional(),
    scope: z.string().optional(),
    as_of: z.string()
  })
})

/**
 * The stack refuses a command read before a person placed the pointer (a
 * remove of a pointer just moved or renamed): it says so, and the service
 * brings the document in step again for the owner of the instance, from a
 * new read of Docs, which sends the command again only if it is still wanted.
 * A refusal of the same document on the same instance is followed again only
 * when Docs says something else than at the last relaunch, and at most
 * MAX_RELAUNCHES times: a person who keeps placing the pointer, or a clock of
 * the stack ahead of the one of the service, does not make a loop. The counts
 * go to the logs with each refusal.
 *
 * shortcut: the relaunches are remembered in memory, per replica; with several replicas a document may be brought
 * in step once per replica, still bounded. A shared store would make it one.
 */
export const refusalRoutes = (deps: { docs: Docs; pointers: Pointers; options: PointerOptions; logger: Logger; now?: () => number }) => {
  const { docs, pointers, options, logger } = deps
  const now = deps.now ?? Date.now
  const relaunches = new Map<string, { count: number; state: string; at: number }>()
  /** The first delivery of each refusal: the queue delivers it again until the delay is past */
  const firstSeen = new Map<string, number>()
  const counters = { relaunched: 0, unchanged: 0, bounded: 0, gone: 0, ignored: 0 }

  const routes: Record<string, Handler> = {
    [DRIVE.pointerRefused]: async (event) => {
      const r = parse(refusal, event)
      if (r.app !== options.app || r.mime !== options.mime || r.reason !== 'stale') {
        counters.ignored++
        return
      }
      const { instance, external_id: docId } = r.command
      const at = now()
      for (const [key, memo] of relaunches) if (at - memo.at > RELAUNCH_MEMORY_MS) relaunches.delete(key)
      for (const [key, first] of firstSeen) if (at - first > RELAUNCH_DELAY_MS * 6) firstSeen.delete(key)
      const key = `${instance}\n${docId}`
      const memo = relaunches.get(key)
      const metric = { instance, documentId: docId, command: r.command.id, counters }
      if (memo && memo.count >= MAX_RELAUNCHES) {
        counters.bounded++
        logger.warn(metric, 'a command refused again: past the bound, left to the night')
        return
      }
      const delivery = `${key}\n${r.command.id ?? ''}\n${r.command.as_of}`
      const first = firstSeen.get(delivery) ?? at
      firstSeen.set(delivery, first)
      if (at - first < RELAUNCH_DELAY_MS) throw new Error('a refused command waits for the moves under way')

      let state: string
      try {
        state = JSON.stringify(await docs.entryPoints([], docId, [instance]))
      } catch (err) {
        if (!(err instanceof DocsError && err.status === 404 && err.json)) throw err
        firstSeen.delete(delivery)
        counters.gone++
        logger.info(metric, 'a refused command on a document that is gone: nothing to bring in step')
        return
      }
      if (memo && memo.state === state) {
        firstSeen.delete(delivery)
        counters.unchanged++
        logger.info(metric, 'a command refused again while Docs says the same: not sent again')
        return
      }
      await pointers.reconcile([{ sub: null, instance, owner: true }], docId)
      // Remembered once done: a relaunch that failed is made again when the queue delivers the refusal again
      relaunches.set(key, { count: (memo?.count ?? 0) + 1, state, at })
      firstSeen.delete(delivery)
      counters.relaunched++
      logger.info(metric, 'a refused command: the document is brought in step again')
    }
  }
  return { routes, counters }
}
