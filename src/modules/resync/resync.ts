import type { Logger } from 'pino'
import type { Docs } from '../../product/port.ts'
import { chunk } from '../../stack/commands.ts'
import type { Grants } from '../grants/grants.ts'
import type { Pointers } from '../pointers/reconcile.ts'

export interface Resync {
  /** Bring every pointer and every grant back to what the sources say: the net under lost events. */
  run(): Promise<{ people: number; grants: number; failures: number }>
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
      const people = await docs.users()
      // A batch that fails does not stop the others
      for (const batch of chunk(people, batchSize)) {
        try {
          await pointers.reconcile(batch.map((p) => ({ sub: p.sub, email: p.email, instance: p.workplace_fqdn ?? null })))
        } catch (err) {
          failures++
          logger.warn({ people: batch.length, err: (err as Error).message }, 'resync: pointers failed')
        }
      }
      const report = { people: people.length, grants: all.length, failures }
      logger.info(report, 'resync done')
      return report
    }
  }
}
