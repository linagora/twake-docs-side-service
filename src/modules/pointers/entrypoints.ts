import { randomUUID } from 'node:crypto'
import type { Logger } from 'pino'
import type { Sql } from '../../db.ts'
import type { Docs, DocSummary } from '../../product/port.ts'
import { DocsError } from '../../product/port.ts'
import type { Commands } from '../../stack/commands.ts'
import { findUserByEmail, findUserByInstance, findUserBySub } from '../users/handlers.ts'

export interface PointerRow {
  id: number
  doc_id: string
  kind: string
  sub: string | null
  sharing_id: string | null
  instance: string
  file_id: string | null
  dir_id: string | null
  name: string | null
  role: string | null
  pending: string | null
  /** The last command sent for the file: its file event is an echo, not a gesture */
  last_command: string | null
  updated_at: string
}

const STUCK_MS = 60_000

export interface PointerOptions {
  suffix: string
  mime: string
  folder: string
  app: string
}

/** The file name of a pointer: the title of the document, made safe for a file. */
export const pointerName = (title: string, suffix: string): string => {
  const base = (title || 'Sans titre').replace(/[/\\\x00]/g, '-').trim().slice(0, 200)
  return `${base || 'Sans titre'}${suffix}`
}

export interface EntryPoints {
  /** Bring the personal pointers of a person to their entry points in Docs. */
  recompute(sub: string): Promise<void>
  /** Bring every pointer of a document to its title. */
  retitle(docId: string, title: string): Promise<void>
  /** Remove every pointer of a document but the ones kept (the owner's, in the trash of Drive). */
  removeAll(docId: string, options?: { exceptInstances?: string[] }): Promise<void>
  /** Write the pointer of a document just created from Drive, at the asked place. */
  place(docId: string, title: string, role: string, sub: string, placement: { instance: string; dir_id: string }): Promise<void>
  /** A reply of the stack: the file of a command. */
  ready(reply: { requestId?: string; command: string; instance: string; fileId?: string; dirId?: string; externalId?: string; gone?: boolean }): Promise<void>
  /** The document went to the trash of Docs: the owner's pointer and the ones in
   * shared drives go to the trash of Drive, the others go. */
  trashAll(docId: string): Promise<void>
  /** The document came back from the trash of Docs: the owner's pointer comes
   * back, everyone with an access gets their entry points again. */
  restoreAll(docId: string): Promise<void>
  /** Recompute the entry points of everyone with an access on the document. */
  recomputeAccessors(docId: string): Promise<void>
  /** The pointer row of a file, or null. */
  findByFile(instance: string, fileId: string): Promise<PointerRow | null>
  /** Bring a pointer back to the name and metadata the side service knows. */
  reset(row: PointerRow): Promise<void>
  /** The file of a pointer moved, maybe to another instance or drive: the row follows it. */
  moved(row: PointerRow, to: { instance: string; fileId: string; dirId: string | null; sharingId: string | null }): Promise<void>
  /** A move the document refuses: the pointer goes back where it was. */
  putBack(row: PointerRow, arrived: { instance: string; fileId: string }): Promise<void>
  /** Put one pointer back out of the trash of Drive. */
  restorePointer(row: PointerRow): Promise<void>
  /** Whether a trash or restore file event is the echo of the last command on the file. */
  consumeEcho(row: PointerRow, command: 'trash' | 'restore'): Promise<boolean>
  /** Record a pointer another writer created for a document of this instance. */
  adopt(row: { docId: string; instance: string; sub: string | null; kind: string; fileId: string; dirId: string | null; name: string; role: string | null }): Promise<void>
}

/**
 * The central algorithm: a person's Drive holds one pointer per entry point,
 * the documents Docs lists for them (`GET /documents/`), and nothing else.
 * Idempotent: the state is read and compared before any command.
 */
export const createEntryPoints = (deps: {
  sql: Sql
  docs: Docs
  commands: Commands
  options: PointerOptions
  logger: Logger
}): EntryPoints => {
  const { sql, docs, commands, options, logger } = deps

  const personalPointers = (sub: string) =>
    sql<PointerRow[]>`select * from pointers where kind = 'personal' and sub = ${sub}`

  const ensure = async (row: {
    /** The row to bring up to date; without it, a new one (or the person's own, for a personal pointer) */
    id?: number
    docId: string
    instance: string
    sub: string | null
    kind: string
    title: string
    role: string | null
    fileId?: string | null
    dirId?: string
    sharingId?: string | null
  }) => {
    const requestId = randomUUID()
    const name = pointerName(row.title, options.suffix)
    if (row.id) {
      await sql`
        update pointers set instance = ${row.instance}, kind = ${row.kind}, sub = ${row.sub}, sharing_id = ${row.sharingId ?? null},
          file_id = ${row.fileId ?? null}, dir_id = coalesce(${row.dirId ?? null}, dir_id), name = ${name}, role = ${row.role},
          pending = ${requestId}, updated_at = now() where id = ${row.id}`
    } else {
      await sql`
        insert into pointers (doc_id, kind, sub, sharing_id, instance, file_id, dir_id, name, role, pending, updated_at)
        values (${row.docId}, ${row.kind}, ${row.sub}, ${row.sharingId ?? null}, ${row.instance}, ${row.fileId ?? null},
                ${row.dirId ?? null}, ${name}, ${row.role}, ${requestId}, now())
        on conflict (doc_id, sub) where kind = 'personal' do update set
          name = excluded.name, role = excluded.role, pending = excluded.pending, updated_at = now()`
    }
    await commands.ensure({
      instance: row.instance,
      requestId,
      externalId: row.docId,
      name,
      mime: options.mime,
      role: row.role ?? undefined,
      app: options.app,
      fileId: row.fileId ?? undefined,
      dirId: row.dirId,
      folder: row.dirId ? undefined : options.folder
    })
  }

  const remove = async (row: PointerRow) => {
    if (!row.file_id) {
      // Never written: forget it
      await sql`delete from pointers where id = ${row.id}`
      return
    }
    const requestId = randomUUID()
    await sql`update pointers set pending = ${requestId}, updated_at = now() where id = ${row.id}`
    await commands.remove({ instance: row.instance, requestId, fileId: row.file_id })
  }

  const trashPointer = async (row: PointerRow) => {
    if (!row.file_id) return
    const requestId = randomUUID()
    await sql`update pointers set pending = ${requestId}, last_command = 'trash', updated_at = now() where id = ${row.id}`
    await commands.trash({ instance: row.instance, requestId, fileId: row.file_id })
  }

  const restorePointer = async (row: PointerRow) => {
    if (!row.file_id) return
    const requestId = randomUUID()
    await sql`update pointers set pending = ${requestId}, last_command = 'restore', updated_at = now() where id = ${row.id}`
    await commands.restore({ instance: row.instance, requestId, fileId: row.file_id })
  }

  /** The file event of the last command, once: the stack does not name the app that trashes or restores. */
  const consumeEcho = async (row: PointerRow, command: 'trash' | 'restore') => {
    if (row.last_command !== command) return false
    await sql`update pointers set last_command = null where id = ${row.id}`
    return true
  }

  const ownerOf = async (docId: string): Promise<string | null> => {
    const rows = await sql<{ creator: string | null }[]>`select creator from documents where id = ${docId}`
    return rows[0]?.creator ?? null
  }

  const recompute = async (sub: string) => {
    const user = await findUserBySub(sql, sub)
    if (!user) {
      logger.warn({ sub }, 'unknown person: no instance, no pointers')
      return
    }
    let roots: DocSummary[]
    try {
      roots = await docs.listEntryPoints(sub)
    } catch (err) {
      // A person Docs does not know has no documents
      if ((err as { status?: number }).status === 403) roots = []
      else throw err
    }
    const wanted = new Map(roots.filter((r) => !r.deleted).map((r) => [r.id, r]))
    // A document the person sees in a shared drive they are member of needs no
    // personal pointer
    const inDrives = await sql<{ doc_id: string }[]>`
      select p.doc_id from pointers p
      join shared_drive_members m on m.sharing_id = p.sharing_id
      where p.kind = 'shared_drive' and m.instance = ${user.instance} and m.status = 'ready'`
    for (const { doc_id } of inDrives) wanted.delete(doc_id)
    const current = await personalPointers(sub)
    const byDoc = new Map(current.map((p) => [p.doc_id, p]))
    for (const [docId, doc] of wanted) {
      const row = byDoc.get(docId)
      const name = pointerName(doc.title, options.suffix)
      // A command the stack never answered (an instance that did not exist
      // yet, a dead letter): asked again, the stack finds the file if it wrote it
      const stuck = row && row.pending && !row.file_id && Date.now() - new Date(row.updated_at).getTime() > STUCK_MS
      if (!row || stuck) {
        await ensure({ docId, instance: user.instance, sub, kind: 'personal', title: doc.title, role: doc.userRole })
      } else if (row.name !== name || row.role !== doc.userRole) {
        await ensure({
          docId,
          instance: user.instance,
          sub,
          kind: 'personal',
          title: doc.title,
          role: doc.userRole,
          fileId: row.file_id
        })
      }
    }
    for (const row of current) {
      if (wanted.has(row.doc_id)) continue
      // The owner's pointer of a document in the trash of Docs stays in the
      // trash of Drive, to be restored from there (T2)
      if (row.role === 'owner' && (await isDeleted(row.doc_id))) continue
      await remove(row)
    }
  }

  const isDeleted = async (docId: string) => {
    const rows = await sql<{ deleted: boolean }[]>`select deleted from documents where id = ${docId}`
    return rows[0]?.deleted ?? false
  }

  const retitle = async (docId: string, title: string) => {
    const rows = await sql<PointerRow[]>`select * from pointers where doc_id = ${docId}`
    const name = pointerName(title, options.suffix)
    for (const row of rows) {
      if (row.name === name) continue
      await ensure({
        docId,
        instance: row.instance,
        sub: row.sub,
        kind: row.kind,
        sharingId: row.sharing_id,
        title,
        role: row.role,
        fileId: row.file_id,
        dirId: row.kind === 'shared_drive' ? (row.dir_id ?? undefined) : undefined
      })
    }
  }

  const removeAll = async (docId: string, opts: { exceptInstances?: string[] } = {}) => {
    const rows = await sql<PointerRow[]>`select * from pointers where doc_id = ${docId}`
    for (const row of rows) {
      if (opts.exceptInstances?.includes(row.instance)) continue
      await remove(row)
    }
  }

  const place = async (docId: string, title: string, role: string, sub: string, placement: { instance: string; dir_id: string }) => {
    const user = await findUserBySub(sql, sub)
    if (!user) {
      logger.warn({ sub }, 'unknown person asked a placement')
      return
    }
    // A placement elsewhere than in the creator's own Drive: a shared drive the
    // creator can write to, known from the sharing members events
    let kind = 'personal'
    let sharingId: string | null = null
    if (placement.instance !== user.instance) {
      // shortcut: a placement in a subfolder of a drive, on an instance owning
      // several, takes the first drive; upgrade when the placement names the drive
      const drives = await sql<{ sharing_id: string }[]>`
        select d.sharing_id from shared_drives d
        join shared_drive_members m on m.sharing_id = d.sharing_id
        where d.owner_instance = ${placement.instance} and m.instance = ${user.instance}
          and m.status = 'ready' and m.read_only = false
        order by (${placement.dir_id} = any(d.root_ids)) desc`
      if (drives.length === 0) {
        logger.warn({ sub, placement }, 'placement refused: not a drive the creator writes to; pointer in the Docs folder')
        await recompute(sub)
        return
      }
      kind = 'shared_drive'
      sharingId = drives[0]!.sharing_id
    }
    await ensure({
      docId,
      instance: placement.instance,
      sub: kind === 'personal' ? sub : null,
      kind,
      sharingId,
      title,
      role,
      dirId: placement.dir_id
    })
  }

  const ready = async (reply: { requestId?: string; command: string; instance: string; fileId?: string; dirId?: string; externalId?: string; gone?: boolean }) => {
    if (!reply.requestId) return
    const rows = await sql<PointerRow[]>`select * from pointers where pending = ${reply.requestId}`
    const row = rows[0]
    if (!row) return
    if (reply.command === 'drive.pointer.remove') {
      await sql`delete from pointers where id = ${row.id}`
      return
    }
    await sql`
      update pointers set file_id = ${reply.fileId ?? row.file_id}, dir_id = ${reply.dirId ?? row.dir_id},
        pending = null, updated_at = now() where id = ${row.id}`
  }

  const trashAll = async (docId: string) => {
    const rows = await sql<PointerRow[]>`select * from pointers where doc_id = ${docId}`
    for (const row of rows) {
      if (row.role === 'owner' || row.kind === 'shared_drive') await trashPointer(row)
      else await remove(row)
    }
  }

  const recomputeAccessors = async (docId: string) => {
    const owner = await ownerOf(docId)
    const subs = new Set<string>()
    if (owner) subs.add(owner)
    if (owner) {
      try {
        for (const access of await docs.listAccesses(owner, docId)) {
          // The accesses of Docs name people by e-mail, not by sub
          const sub = access.sub ?? (access.email ? (await findUserByEmail(sql, access.email))?.sub : null)
          if (sub) subs.add(sub)
        }
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        logger.warn({ docId, status: err.status }, 'cannot list the accesses: holders only')
      }
    }
    const holders = await sql<{ sub: string }[]>`
      select distinct sub from pointers where kind = 'personal' and sub is not null and doc_id = ${docId}`
    for (const h of holders) subs.add(h.sub)
    for (const sub of subs) await recompute(sub)
  }

  const restoreAll = async (docId: string) => {
    const rows = await sql<PointerRow[]>`select * from pointers where doc_id = ${docId}`
    for (const row of rows) {
      if (row.role === 'owner' || row.kind === 'shared_drive') await restorePointer(row)
    }
    await recomputeAccessors(docId)
  }

  const findByFile = async (instance: string, fileId: string) => {
    const rows = await sql<PointerRow[]>`select * from pointers where instance = ${instance} and file_id = ${fileId}`
    return rows[0] ?? null
  }

  const titleOf = (row: PointerRow) => (row.name ?? '').replace(new RegExp(`${options.suffix.replace('.', '\\.')}$`), '')

  const reset = async (row: PointerRow) => {
    await ensure({
      id: row.id,
      docId: row.doc_id,
      instance: row.instance,
      sub: row.sub,
      kind: row.kind,
      sharingId: row.sharing_id,
      title: titleOf(row),
      role: row.role,
      fileId: row.file_id
    })
  }

  const moved = async (row: PointerRow, to: { instance: string; fileId: string; dirId: string | null; sharingId: string | null }) => {
    const kind = to.sharingId ? 'shared_drive' : 'personal'
    const sub = kind === 'personal' ? ((await findUserByInstance(sql, to.instance))?.sub ?? null) : null
    if (sub) {
      // The person had another pointer to the document: one is enough
      for (const other of await sql<PointerRow[]>`
        select * from pointers where doc_id = ${row.doc_id} and kind = 'personal' and sub = ${sub} and id <> ${row.id}`) {
        if (other.file_id) await commands.remove({ instance: other.instance, requestId: randomUUID(), fileId: other.file_id })
        await sql`delete from pointers where id = ${other.id}`
      }
    }
    await sql`
      update pointers set instance = ${to.instance}, file_id = ${to.fileId}, dir_id = ${to.dirId}, kind = ${kind}, sub = ${sub},
        sharing_id = ${to.sharingId}, updated_at = now() where id = ${row.id}`
    // The stack copies no metadata to another instance: the pointer takes them
    // back, and the reply brings its folder
    if (to.instance !== row.instance) await reset({ ...row, instance: to.instance, file_id: to.fileId, kind, sub, sharing_id: to.sharingId })
  }

  const putBack = async (row: PointerRow, arrived: { instance: string; fileId: string }) => {
    const home = arrived.instance === row.instance
    // Elsewhere, the file is a new one: it goes, and the stack writes the pointer again at home
    if (!home) await commands.remove({ instance: arrived.instance, requestId: randomUUID(), fileId: arrived.fileId })
    await ensure({
      id: row.id,
      docId: row.doc_id,
      instance: row.instance,
      sub: row.sub,
      kind: row.kind,
      sharingId: row.sharing_id,
      title: titleOf(row),
      role: row.role,
      fileId: home ? arrived.fileId : null,
      dirId: row.dir_id ?? undefined
    })
  }

  const adopt = async (row: { docId: string; instance: string; sub: string | null; kind: string; fileId: string; dirId: string | null; name: string; role: string | null }) => {
    await sql`
      insert into pointers (doc_id, kind, sub, sharing_id, instance, file_id, dir_id, name, role, pending, updated_at)
      values (${row.docId}, ${row.kind}, ${row.sub}, null, ${row.instance}, ${row.fileId}, ${row.dirId}, ${row.name}, ${row.role}, null, now())
      on conflict (doc_id, sub) where kind = 'personal' do update set
        file_id = excluded.file_id, dir_id = excluded.dir_id, name = excluded.name, pending = null, updated_at = now()`
  }

  return { recompute, retitle, removeAll, place, ready, trashAll, restoreAll, recomputeAccessors, findByFile, reset, moved, putBack, adopt, restorePointer, consumeEcho }
}
