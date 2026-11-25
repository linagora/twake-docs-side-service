import { z } from 'zod'
import type { Logger } from 'pino'
import type { Sql } from '../../db.ts'
import { MalformedEventError, type Incoming } from '../../events/envelope.ts'
import { DOCS, DRIVE } from '../../events/topology.ts'
import type { Handler } from '../../events/router.ts'
import type { Docs } from '../../product/port.ts'
import { DocsError } from '../../product/port.ts'
import type { GrantSync } from '../grants/sync.ts'
import { findUserByInstance } from '../users/handlers.ts'
import { pointerName, type EntryPoints, type PointerOptions, type PointerRow } from './entrypoints.ts'

const document = z.object({
  id: z.string().min(1),
  title: z.string().default(''),
  parent_id: z.string().nullable().optional(),
  depth: z.number().optional(),
  creator: z.string().nullable().optional(),
  deleted: z.boolean().optional(),
  placement: z.object({ instance: z.string().min(1), dir_id: z.string().min(1) }).optional()
})

const access = z.object({
  document_id: z.string().min(1),
  sub: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  role: z.string(),
  managed: z.boolean().optional()
})

const grant = z.object({
  document_id: z.string().min(1),
  grant_id: z.string().min(1),
  source_kind: z.string(),
  source_id: z.string(),
  role: z.string()
})

const ready = z.object({
  requestId: z.string().optional(),
  command: z.string(),
  instance: z.string(),
  fileId: z.string().optional(),
  dirId: z.string().optional(),
  externalId: z.string().optional(),
  gone: z.boolean().optional()
})

const file = z.object({
  id: z.string().min(1),
  instance: z.string().min(1),
  dir_id: z.string().optional(),
  name: z.string(),
  mime: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  updated_by_apps: z.array(z.string()).optional(),
  drive_id: z.string().optional(),
  from: z.object({ id: z.string(), instance: z.string() }).optional()
})
type FileEvent = z.infer<typeof file>

const parse = <T>(schema: z.ZodType<T>, event: Incoming): T => {
  const parsed = schema.safeParse(event.payload)
  if (!parsed.success) throw new MalformedEventError(`${event.type}: ${parsed.error.message}`)
  return parsed.data
}

const externalIdOf = (f: FileEvent): string | null => {
  const id = f.metadata?.['externalId']
  return typeof id === 'string' && id ? id : null
}

export const pointerRoutes = (deps: {
  sql: Sql
  docs: Docs
  entryPoints: EntryPoints
  grants: GrantSync
  options: PointerOptions
  logger: Logger
}): Record<string, Handler> => {
  const { sql, docs, entryPoints, grants, options, logger } = deps

  const remember = async (doc: z.infer<typeof document>) => {
    await sql`
      insert into documents (id, title, parent_id, creator, deleted, updated_at)
      values (${doc.id}, ${doc.title}, ${doc.parent_id ?? null}, ${doc.creator ?? null}, ${doc.deleted ?? false}, now())
      on conflict (id) do update set title = excluded.title, parent_id = excluded.parent_id,
        creator = coalesce(excluded.creator, documents.creator), deleted = excluded.deleted, updated_at = now()`
  }

  const isDeleted = async (docId: string) => {
    const rows = await sql<{ deleted: boolean }[]>`select deleted from documents where id = ${docId}`
    return rows[0]?.deleted ?? false
  }

  /** The last app that wrote the file is the side service: its own echo. */
  const ownWrite = (f: FileEvent) => f.updated_by_apps?.at(-1) === options.app

  /** The person who acts on a file of their Drive: the owner of the instance. */
  const actorOf = async (f: FileEvent) => (await findUserByInstance(sql, f.instance))?.sub ?? null

  /** Whether the person moving a pointer in or out of a drive owns or administers the document. */
  const mayMoveAcrossDrives = async (row: PointerRow, f: FileEvent) => {
    let role = row.kind === 'personal' ? row.role : null
    if (!role) {
      const actor = await actorOf(f)
      // Between two drives of an organization: Drive checked the rights on both
      if (!actor) return true
      try {
        role = (await docs.getDocument(actor, row.doc_id)).userRole
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        return false
      }
    }
    return role === 'owner' || role === 'administrator'
  }

  return {
    [DOCS.documentCreated]: async (event) => {
      const doc = parse(document, event)
      await remember(doc)
      const creator = doc.creator ?? event.actor
      if (!creator) return
      if (doc.placement && (doc.parent_id ?? null) === null) {
        await entryPoints.place(doc.id, doc.title, 'owner', creator, doc.placement)
        // In a shared drive, the members of the drive get the document
        await grants.syncDocument(doc.id)
        return
      }
      // A root: an entry point of its creator. A subpage: nothing for anyone.
      if ((doc.parent_id ?? null) === null) await entryPoints.recompute(creator)
    },
    [DOCS.documentUpdated]: async (event) => {
      const doc = parse(document, event)
      await remember(doc)
      await entryPoints.retitle(doc.id, doc.title)
    },
    [DOCS.documentMoved]: async (event) => {
      const doc = parse(document, event)
      await remember(doc)
      // The entry points of everyone with an access may have changed
      await entryPoints.recomputeAccessors(doc.id)
      // Docs drops the direct accesses of a document moved into another tree:
      // the ones its grants give are posed again (M4)
      await grants.syncDocument(doc.id)
    },
    [DOCS.documentTrashed]: async (event) => {
      const doc = parse(document, event)
      await remember({ ...doc, deleted: true })
      await entryPoints.trashAll(doc.id)
      // Subpages shared alone: their holders lose their entry point
      const children = await sql<{ id: string }[]>`select id from documents where parent_id = ${doc.id}`
      for (const child of children) await entryPoints.recomputeAccessors(child.id)
    },
    [DOCS.documentRestored]: async (event) => {
      const doc = parse(document, event)
      await remember({ ...doc, deleted: false })
      await entryPoints.restoreAll(doc.id)
    },
    [DOCS.documentDeleted]: async (event) => {
      const { id } = parse(z.object({ id: z.string().min(1) }), event)
      await entryPoints.removeAll(id)
      await sql`delete from documents where id = ${id}`
    },
    [DOCS.accessCreated]: async (event) => {
      const a = parse(access, event)
      if (a.sub) await entryPoints.recompute(a.sub)
    },
    [DOCS.accessUpdated]: async (event) => {
      const a = parse(access, event)
      if (a.sub) await entryPoints.recompute(a.sub)
    },
    [DOCS.accessDeleted]: async (event) => {
      const a = parse(access, event)
      if (a.sub) await entryPoints.recompute(a.sub)
    },
    [DOCS.invitationCreated]: async () => {},
    [DOCS.invitationDeleted]: async () => {},
    [DOCS.grantCreated]: async (event) => {
      const g = parse(grant, event)
      await sql`
        insert into grants (grant_id, doc_id, source_kind, source_id, role)
        values (${g.grant_id}, ${g.document_id}, ${g.source_kind}, ${g.source_id}, ${g.role})
        on conflict (grant_id) do update set role = excluded.role`
      // A group also gets its member count on the grant
      if (g.source_kind === 'group') await grants.syncGroup(g.source_id)
      else await grants.syncDocument(g.document_id)
    },
    [DOCS.grantUpdated]: async (event) => {
      const g = parse(grant, event)
      await sql`update grants set role = ${g.role} where grant_id = ${g.grant_id}`
      await grants.syncDocument(g.document_id)
    },
    [DOCS.grantDeleted]: async (event) => {
      const g = parse(grant, event)
      await sql`delete from grants where grant_id = ${g.grant_id}`
      await grants.syncDocument(g.document_id)
    },
    [DRIVE.pointerReady]: async (event) => {
      await entryPoints.ready(parse(ready, event))
    },

    // What people do to the pointers in Drive
    [DRIVE.fileCreated]: async (event) => {
      const f = parse(file, event)
      const externalId = externalIdOf(f)
      if (!externalId || ownWrite(f)) return
      // Someone wrote a pointer by hand (an upload with the metadata): the
      // document, if it exists, is theirs to point to only if they can read it
      const actor = await actorOf(f)
      if (!actor) return
      try {
        const doc = await docs.getDocument(actor, externalId)
        await entryPoints.adopt({ docId: externalId, instance: f.instance, sub: actor, kind: 'personal', fileId: f.id, dirId: f.dir_id ?? null, name: f.name, role: doc.userRole })
        await entryPoints.recompute(actor)
      } catch (err) {
        if (err instanceof DocsError) logger.warn({ fileId: f.id, externalId, status: err.status }, 'a pointer to a document the person cannot read')
        else throw err
      }
    },
    [DRIVE.fileCopied]: async (event) => {
      const f = parse(file, event)
      const externalId = externalIdOf(f)
      if (!externalId) return
      // A copy in Drive is a new document, owned by the one who copies (M5, M6)
      const actor = await actorOf(f)
      if (!actor) return
      const copy = await docs.duplicate(actor, externalId)
      const title = f.name.replace(new RegExp(`${options.suffix.replace('.', '\\.')}$`), '')
      await docs.updateTitle(actor, copy.id, title)
      await entryPoints.adopt({ docId: copy.id, instance: f.instance, sub: actor, kind: 'personal', fileId: f.id, dirId: f.dir_id ?? null, name: pointerName(title, options.suffix), role: 'owner' })
      // Rewrite the metadata of the copy under its own document
      const row = await entryPoints.findByFile(f.instance, f.id)
      if (row) await entryPoints.reset(row)
    },
    [DRIVE.fileUpdated]: async (event) => {
      const f = parse(file, event)
      if (ownWrite(f)) return
      const row = await entryPoints.findByFile(f.instance, f.id)
      if (!row) return
      const externalId = externalIdOf(f)
      if (externalId !== row.doc_id || (f.metadata?.['externalRole'] ?? null) !== (row.role ?? null)) {
        // The metadata are the side service's: put them back
        await entryPoints.reset(row)
        return
      }
      if (f.name === row.name) return
      // Renamed in Drive: the title of Docs follows when the person may edit (R2),
      // else the pointer takes its title back (R3)
      const actor = await actorOf(f)
      const title = f.name.replace(new RegExp(`${options.suffix.replace('.', '\\.')}$`), '')
      try {
        if (!actor) throw new DocsError(403, 'no actor')
        await docs.updateTitle(actor, row.doc_id, title)
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        await entryPoints.reset(row)
      }
    },
    [DRIVE.fileMoved]: async (event) => {
      const f = parse(file, event)
      const from = f.from ?? f
      const row = await entryPoints.findByFile(from.instance, from.id)
      if (!row) return
      const sharingId = f.drive_id ?? null
      const changesDrive = sharingId !== row.sharing_id
      if (changesDrive && !(await mayMoveAcrossDrives(row, f))) {
        // Only an owner or an administrator takes a document in or out of a shared drive (S11)
        logger.info({ docId: row.doc_id, instance: f.instance }, 'move refused: the pointer goes back')
        await entryPoints.putBack(row, { instance: f.instance, fileId: f.id })
        return
      }
      await entryPoints.moved(row, { instance: f.instance, fileId: f.id, dirId: f.dir_id ?? null, sharingId })
      if (!changesDrive) return
      // The members of the drives follow the pointer (S1, S3, S12), and a
      // member needs no personal pointer any more (S2)
      await grants.syncDocument(row.doc_id)
      await entryPoints.recomputeAccessors(row.doc_id)
    },
    [DRIVE.fileTrashed]: async (event) => {
      const f = parse(file, event)
      const row = await entryPoints.findByFile(f.instance, f.id)
      if (!row) return
      if (await entryPoints.consumeEcho(row, 'trash')) return // asked by the side service
      if (await isDeleted(row.doc_id)) return // the trash came from Docs
      if (row.role !== 'owner' || row.kind !== 'personal') {
        // Only the owner trashes a document (T3, T7): the pointer comes back
        await entryPoints.restorePointer(row)
        return
      }
      const actor = await actorOf(f)
      try {
        if (!actor) throw new DocsError(403, 'no actor')
        await docs.trash(actor, row.doc_id)
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        await entryPoints.restorePointer(row)
      }
    },
    [DRIVE.fileRestored]: async (event) => {
      const f = parse(file, event)
      const row = await entryPoints.findByFile(f.instance, f.id)
      if (!row) return
      if (await entryPoints.consumeEcho(row, 'restore')) return
      if (!(await isDeleted(row.doc_id))) return // the restore came from Docs, or nothing to do
      const actor = await actorOf(f)
      if (!actor) return
      try {
        await docs.restore(actor, row.doc_id)
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        logger.warn({ docId: row.doc_id, status: err.status }, 'Docs refused the restore')
      }
    },
    [DRIVE.fileDestroyed]: async (event) => {
      const f = parse(file, event)
      await sql`delete from pointers where instance = ${f.instance} and file_id = ${f.id}`
    }
  }
}
