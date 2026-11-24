import { z } from 'zod'
import type { Sql } from '../../db.ts'
import { MalformedEventError, type Incoming } from '../../events/envelope.ts'
import { DRIVE } from '../../events/topology.ts'
import type { Handler } from '../../events/router.ts'
import type { GrantSync } from '../grants/sync.ts'

const memberEvent = z.object({
  sharing_id: z.string().min(1),
  instance: z.string().min(1),
  owner: z.boolean(),
  sharer: z.string().optional(),
  drive: z.boolean().optional(),
  member: z.string().optional(),
  read_only: z.boolean().optional(),
  status: z.string().optional(),
  file_ids: z.array(z.string()).optional(),
  name: z.string().optional()
})

/** The instances of a sharing are URLs; the side service knows people by domain. */
export const hostOf = (instance: string): string => instance.replace(/^https?:\/\//, '').replace(/\/$/, '')

const parse = (event: Incoming) => {
  const parsed = memberEvent.safeParse(event.payload)
  if (!parsed.success) throw new MalformedEventError(`${event.type}: ${parsed.error.message}`)
  return parsed.data
}

/**
 * The members of the shared drives, from the sharing events of the stack. The
 * owner's instance publishes the state of each member: that is the one kept.
 * The documents whose pointer is in a drive get the accesses of its members.
 */
export const driveRoutes = (deps: { sql: Sql; grants: GrantSync }): Record<string, Handler> => {
  const { sql, grants } = deps

  const upsert = async (event: Incoming) => {
    const m = parse(event)
    if (!m.drive || !m.owner || !m.member) return
    await sql`
      insert into shared_drives (sharing_id, owner_instance, root_ids, name)
      values (${m.sharing_id}, ${hostOf(m.instance)}, ${m.file_ids ?? []}, ${m.name ?? ''})
      on conflict (sharing_id) do update set owner_instance = excluded.owner_instance,
        root_ids = excluded.root_ids, name = case when excluded.name = '' then shared_drives.name else excluded.name end`
    await sql`
      insert into shared_drive_members (sharing_id, instance, read_only, status)
      values (${m.sharing_id}, ${hostOf(m.member)}, ${m.read_only ?? false}, ${m.status ?? ''})
      on conflict (sharing_id, instance) do update set read_only = excluded.read_only, status = excluded.status`
    await grants.syncDrive(m.sharing_id)
  }

  return {
    [DRIVE.memberAdded]: upsert,
    [DRIVE.memberUpdated]: upsert,
    [DRIVE.memberRemoved]: async (event) => {
      const m = parse(event)
      if (!m.drive || !m.owner) return
      if (m.member) {
        await sql`delete from shared_drive_members where sharing_id = ${m.sharing_id} and instance = ${hostOf(m.member)}`
      } else {
        // The owner revoked the whole drive
        await sql`delete from shared_drive_members where sharing_id = ${m.sharing_id}`
      }
      await grants.syncDrive(m.sharing_id)
    }
  }
}
