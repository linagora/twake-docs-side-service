import { z } from 'zod'
import type { Sql } from '../../db.ts'
import { MalformedEventError, type Incoming } from '../../events/envelope.ts'
import { PLATFORM } from '../../events/topology.ts'
import type { Handler } from '../../events/router.ts'
import type { Docs } from '../../product/port.ts'
import { DocsError } from '../../product/port.ts'
import { groupDocId, type GrantSync } from '../grants/sync.ts'

const member = z.object({
  username: z.string().optional(),
  email: z.string().min(1),
  workplaceFqdn: z.string().optional()
})

const group = z.object({
  organizationId: z.string().min(1),
  id: z.string().min(1),
  name: z.string().optional(),
  members: z.array(member).optional()
})

const parse = (event: Incoming) => {
  const parsed = group.safeParse(event.payload)
  if (!parsed.success) throw new MalformedEventError(`${event.type}: ${parsed.error.message}`)
  return { ...parsed.data, groupId: groupDocId(parsed.data.organizationId, parsed.data.id) }
}

/**
 * The groups of the organizations, from the b2b exchange (ADR 066): the side
 * service keeps their members by e-mail, the key it shares with Docs, and
 * unfolds the grants on them.
 */
export const groupRoutes = (deps: { sql: Sql; docs: Docs; grants: GrantSync }): Record<string, Handler> => {
  const { sql, docs, grants } = deps

  const addMembers = async (orgId: string, groupId: string, members: z.infer<typeof member>[]) => {
    for (const m of members) {
      await sql`
        insert into group_members (org_id, group_id, email, sub, instance)
        values (${orgId}, ${groupId}, ${m.email.toLowerCase()}, ${m.username ?? null}, ${m.workplaceFqdn ?? null})
        on conflict (group_id, email) do update set sub = excluded.sub, instance = excluded.instance`
    }
  }

  return {
    [PLATFORM.groupCreated]: async (event) => {
      const g = parse(event)
      await sql`
        insert into groups (group_id, org_id, name) values (${g.groupId}, ${g.organizationId}, ${g.name ?? ''})
        on conflict (group_id) do update set name = excluded.name`
      await sql`delete from group_members where group_id = ${g.groupId}`
      await addMembers(g.organizationId, g.groupId, g.members ?? [])
      await grants.syncGroup(g.groupId)
    },
    [PLATFORM.groupUpdated]: async (event) => {
      const g = parse(event)
      if (g.name !== undefined) await sql`update groups set name = ${g.name} where group_id = ${g.groupId}`
    },
    [PLATFORM.groupDeleted]: async (event) => {
      const g = parse(event)
      await sql`delete from group_members where group_id = ${g.groupId}`
      await sql`delete from groups where group_id = ${g.groupId}`
      // The line leaves the share dialog (G8); the grant.deleted events take the accesses away
      const rows = await sql<{ grant_id: string; doc_id: string }[]>`
        select grant_id, doc_id from grants where source_kind = 'group' and source_id = ${g.groupId}`
      for (const row of rows) {
        await docs.deleteGrant(row.doc_id, row.grant_id).catch((err: unknown) => {
          if (!(err instanceof DocsError) || err.status !== 404) throw err
        })
      }
      await grants.syncGroup(g.groupId)
    },
    [PLATFORM.groupMemberAdded]: async (event) => {
      const g = parse(event)
      await addMembers(g.organizationId, g.groupId, g.members ?? [])
      await grants.syncGroup(g.groupId)
    },
    [PLATFORM.groupMemberRemoved]: async (event) => {
      const g = parse(event)
      for (const m of g.members ?? []) {
        await sql`delete from group_members where group_id = ${g.groupId} and email = ${m.email.toLowerCase()}`
      }
      await grants.syncGroup(g.groupId)
    }
  }
}
