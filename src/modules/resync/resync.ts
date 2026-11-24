import type { Logger } from 'pino'
import type { Sql } from '../../db.ts'
import type { GrantSync } from '../grants/sync.ts'
import type { EntryPoints } from '../pointers/entrypoints.ts'

export interface Resync {
  /** Bring every pointer and every managed access back to what Docs says: the net under lost events. */
  run(): Promise<{ users: number; documents: number; failures: number }>
}

/**
 * The resynchronisation of the spec: at startup and every night, the entry
 * points of every known person and the accesses of every granted document are
 * recomputed. Every step is idempotent, so a lost event costs one night.
 */
export const createResync = (deps: { sql: Sql; entryPoints: EntryPoints; grants: GrantSync; logger: Logger }): Resync => {
  const { sql, entryPoints, grants, logger } = deps
  return {
    async run() {
      let failures = 0
      const users = await sql<{ sub: string }[]>`select sub from users order by sub`
      for (const { sub } of users) {
        try {
          await entryPoints.recompute(sub)
        } catch (err) {
          failures++
          logger.warn({ sub, err: (err as Error).message }, 'resync: entry points failed')
        }
      }
      const documents = await sql<{ doc_id: string }[]>`
        select doc_id from grants union select distinct doc_id from pointers where kind = 'shared_drive'`
      for (const { doc_id } of documents) {
        try {
          await grants.syncDocument(doc_id)
        } catch (err) {
          failures++
          logger.warn({ docId: doc_id, err: (err as Error).message }, 'resync: accesses failed')
        }
      }
      const report = { users: users.length, documents: documents.length, failures }
      logger.info(report, 'resync done')
      return report
    }
  }
}
