import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
import type { Sql } from '../../db.ts'
import type { Docs, ManagedAccess, Role } from '../../product/port.ts'
import { DocsError } from '../../product/port.ts'

/**
 * The id the stack gives a group of the organization in its suggestions, and
 * which a grant keeps as source_id: `GroupDocID` of cozy-stack.
 */
export const groupDocId = (orgId: string, externalId: string): string =>
  'b2b-group-' +
  createHash('sha256').update(`${orgId.trim()}\0${externalId.trim()}`).digest('hex').slice(0, 32)

const RANK: Record<string, number> = { reader: 1, commenter: 2, editor: 3, administrator: 4 }

const stronger = (a: ManagedAccess['role'] | undefined, b: ManagedAccess['role']): ManagedAccess['role'] =>
  !a || (RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a

const managedRole = (role: string): ManagedAccess['role'] =>
  role === 'owner' ? 'administrator' : ((RANK[role] ? role : 'reader') as ManagedAccess['role'])

export interface GrantRow {
  grant_id: string
  doc_id: string
  source_kind: string
  source_id: string
  role: string
}

export interface GrantSync {
  /** Write in Docs the accesses the grants of a document give: one per member, the strongest role. */
  syncDocument(docId: string): Promise<void>
  /** Every document granted to a group, after its members changed. */
  syncGroup(groupId: string): Promise<void>
  /** Every document whose pointer is in a shared drive, after its members changed. */
  syncDrive(sharingId: string): Promise<void>
}

/**
 * A grant is a line of the share dialog (a group of the organization, the
 * members of a shared drive); Docs only knows accesses per person. The side
 * service unfolds the grants into managed accesses, recomputed on every change
 * of a grant, of a group or of a drive (spec, « Groupes » and « Shared drive »).
 */
export const createGrantSync = (deps: { sql: Sql; docs: Docs; logger: Logger }): GrantSync => {
  const { sql, docs, logger } = deps

  const membersOf = async (grant: GrantRow): Promise<{ email: string; role: ManagedAccess['role'] }[]> => {
    if (grant.source_kind === 'group') {
      const rows = await sql<{ email: string }[]>`select email from group_members where group_id = ${grant.source_id}`
      return rows.map((r) => ({ email: r.email, role: managedRole(grant.role) }))
    }
    if (grant.source_kind === 'shared_drive') {
      const rows = await sql<{ email: string; read_only: boolean }[]>`
        select u.email, m.read_only from shared_drive_members m
        join users u on u.instance = m.instance
        where m.sharing_id = ${grant.source_id} and m.status = 'ready'`
      return rows.map((r) => ({ email: r.email, role: r.read_only ? 'reader' : managedRole(grant.role) }))
    }
    return []
  }

  const syncDocument = async (docId: string) => {
    // A pointer in a shared drive gives the document a grant of the drive
    const drivePointers = await sql<{ sharing_id: string }[]>`
      select distinct sharing_id from pointers where doc_id = ${docId} and kind = 'shared_drive' and sharing_id is not null`
    const all = await sql<GrantRow[]>`select * from grants where doc_id = ${docId}`
    const grants: GrantRow[] = []
    for (const g of all) {
      if (g.source_kind !== 'shared_drive' || drivePointers.some((p) => p.sharing_id === g.source_id)) {
        grants.push(g)
        continue
      }
      // The pointer left the drive: its members lose the access they held from it (S3, S12)
      await docs.deleteGrant(docId, g.grant_id).catch((err: unknown) => {
        if (!(err instanceof DocsError)) throw err
      })
      await sql`delete from grants where grant_id = ${g.grant_id}`
    }
    for (const { sharing_id } of drivePointers) {
      if (grants.some((g) => g.source_kind === 'shared_drive' && g.source_id === sharing_id)) continue
      const drive = (await sql<{ name: string }[]>`select name from shared_drives where sharing_id = ${sharing_id}`)[0]
      const count = await sql<{ n: number }[]>`
        select count(*)::int as n from shared_drive_members where sharing_id = ${sharing_id} and status = 'ready'`
      // The grant.created event brings the row back here
      await docs.ensureSharedDriveGrant(docId, {
        sourceId: sharing_id,
        name: drive?.name || sharing_id,
        role: 'editor',
        memberCount: count[0]?.n ?? 0
      })
      return
    }
    const owner = (await sql<{ email: string | null }[]>`
      select u.email from documents d join users u on u.sub = d.creator where d.id = ${docId}`)[0]?.email
    const wanted = new Map<string, ManagedAccess['role']>()
    for (const grant of grants) {
      for (const member of await membersOf(grant)) {
        const key = member.email.toLowerCase()
        if (owner && key === owner.toLowerCase()) continue
        wanted.set(key, stronger(wanted.get(key), member.role))
      }
    }
    const accesses = [...wanted].map(([email, role]) => ({ email, role }))
    try {
      const report = await docs.putManagedAccesses(docId, accesses)
      if (report.unknown.length > 0) logger.info({ docId, unknown: report.unknown }, 'members Docs does not know yet')
    } catch (err) {
      if (err instanceof DocsError && err.status === 404) {
        logger.warn({ docId }, 'managed accesses of a document Docs no longer has')
        return
      }
      throw err
    }
  }

  const syncGroup = async (groupId: string) => {
    const count = await sql<{ n: number }[]>`select count(*)::int as n from group_members where group_id = ${groupId}`
    const grants = await sql<GrantRow[]>`select * from grants where source_kind = 'group' and source_id = ${groupId}`
    for (const grant of grants) {
      await docs.patchGrant(grant.grant_id, { memberCount: count[0]?.n ?? 0 }).catch((err: unknown) => {
        if (!(err instanceof DocsError)) throw err
      })
      await syncDocument(grant.doc_id)
    }
  }

  const syncDrive = async (sharingId: string) => {
    const docs = await sql<{ doc_id: string }[]>`
      select distinct doc_id from pointers where kind = 'shared_drive' and sharing_id = ${sharingId}
      union select doc_id from grants where source_kind = 'shared_drive' and source_id = ${sharingId}`
    for (const { doc_id } of docs) await syncDocument(doc_id)
  }

  return { syncDocument, syncGroup, syncDrive }
}
