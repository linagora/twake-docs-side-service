import type { Logger } from 'pino'
import type { Docs } from '../../product/port.ts'
import { chunk } from '../../stack/commands.ts'
import type { Grants } from '../grants/grants.ts'
import type { Pointers } from '../pointers/reconcile.ts'

export interface Resync {
  /** Bring every pointer and every grant back to what the sources say: the net under lost events. */
  run(): Promise<{ people: number; grants: number; restored: number; failures: number }>
}

/**
 * The resynchronisation of the spec: at startup and every night, every grant
 * reads its members again, then every person Docs knows gets their pointers
 * compared with their entry points, in batches. Every step is idempotent, so
 * a lost event costs one night.
 */
export const createResync = (deps: { docs: Docs; pointers: Pointers; grants: Grants; batchSize: number; logger: Logger }): Resync => {
  const { docs, pointers, grants, batchSize, logger } = deps
  return {
    async run() {
      let failures = 0
      const all = await docs.grants()
      // A drive is asked once, whatever the number of grants on it
      const asked = new Set<string>()
      for (const grant of all) {
        if (grant.source_kind === 'shared_drive') {
          const drive = `${grant.owner_instance}/${grant.source_id}`
          if (asked.has(drive)) continue
          asked.add(drive)
        }
        try {
          await grants.sync(grant)
        } catch (err) {
          failures++
          logger.warn({ grantId: grant.id, err: (err as Error).message }, 'resync: grant failed')
        }
      }
      // A state of a drive that changes no member recomputes nothing: an access changed outside the grants comes back here
      const accesses = { documents: 0, restored: 0, removed: 0 }
      try {
        let after: string | null = null
        do {
          const page = await docs.recomputeGrantAccesses(after, Math.min(batchSize, 200))
          accesses.documents += page.documents
          accesses.restored += page.restored
          accesses.removed += page.removed
          after = page.next
        } while (after)
      } catch (err) {
        failures++
        logger.warn({ ...accesses, err: (err as Error).message }, 'resync: accesses of the grants failed')
      }
      logger.info(accesses, 'resync: accesses of the grants recomputed')
      const people = await docs.users()
      // A batch that fails does not stop the others
      for (const batch of chunk(people, batchSize)) {
        try {
          failures += await pointers.reconcile(batch.map((p) => ({ sub: p.sub, email: p.email, instance: p.workplace_fqdn ?? null })))
        } catch (err) {
          failures++
          logger.warn({ people: batch.length, err: (err as Error).message }, 'resync: pointers failed')
        }
      }
      const report = { people: people.length, grants: all.length, restored: accesses.restored, failures }
      logger.info(report, 'resync done')
      return report
    }
  }
}
