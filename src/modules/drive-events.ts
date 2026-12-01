import { z } from 'zod'
import type { Logger } from 'pino'
import { DRIVE } from '../events/topology.ts'
import type { Handler } from '../events/router.ts'
import type { Docs, Gesture, GestureResult } from '../product/port.ts'
import { DocsError } from '../product/port.ts'
import { documentOf, parse } from './docs-events.ts'
import { docsMembersOf, driveMemberList } from './grants/grants.ts'
import { pointerName, titleOf, type PointerOptions, type Pointers } from './pointers/reconcile.ts'

const file = z.object({
  id: z.string().min(1),
  instance: z.string().min(1),
  dir_id: z.string().optional(),
  name: z.string(),
  mime: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  written_by: z.string().optional(),
  actor: z.object({ sub: z.string().min(1), email: z.string().optional() }).optional(),
  drive_id: z.string().optional(),
  drive_name: z.string().optional(),
  /** On a move into another drive, its members as the stack read them at drive_members_at: read apart, the move must not depend on them */
  drive_members: z.unknown().optional(),
  drive_members_at: z.iso.datetime({ offset: true }).optional(),
  /** The member of the drive of the owner who wrote, absent when it is the owner herself or the service */
  author: z.object({ instance: z.string(), email: z.string().optional() }).optional(),
  updated_at: z.iso.datetime({ offset: true }).optional(),
  from: z
    .object({ id: z.string(), instance: z.string(), dir_id: z.string().optional(), drive_id: z.string().optional(), name: z.string().optional() })
    .optional()
})

/** What Docs gives its documents: an id never carries a path or a query. */
const SAFE_ID = /^[\w-]{1,100}$/
/** How long a move Docs cannot prove yet is delivered again: the queue retries at 1, 2 and 4 s, three tries */
const UNPROVEN_RETRY_MS = 10_000
type FileData = z.infer<typeof file>
/** With the date of the gesture: the stack's, else the time of the event, else now */
type FileEvent = FileData & { updated_at: string }

/**
 * The members of the drive a move enters, for Docs to give them the document at once (MOV-22); none from a stack of
 * before. A malformed list is left out: the move goes without it, and the state of the drive brings the members.
 */
const arrivalMembers = (f: FileData, logger: Logger) => {
  if (f.drive_members === undefined || !f.drive_members_at) return {}
  const list = driveMemberList.safeParse(f.drive_members)
  if (!list.success) {
    logger.warn({ fileId: f.id, driveId: f.drive_id }, 'malformed members of the drive entered: the move goes without them')
    return {}
  }
  return { members: docsMembersOf(list.data), members_as_of: f.drive_members_at }
}

const meta = (f: FileData, key: string): string | null => {
  const v = f.metadata?.[key]
  return typeof v === 'string' && v ? v : null
}

/**
 * What people do to the pointers in Drive. The writes of the service itself
 * (`written_by`) are its echo. Docs keeps the date of the last gesture it
 * applied, and refuses an older one, delivered late: it changes nothing.
 */
export const driveRoutes = (deps: {
  docs: Docs
  pointers: Pointers
  options: PointerOptions
  logger: Logger
}): Record<string, Handler> => {
  const { docs, pointers, options, logger } = deps
  /** The first try of each move Docs cannot prove yet: the queue tries it again in this process */
  const firstTries = new Map<string, number>()

  const own = (f: FileData) => f.written_by === options.app

  /** The member who did the gesture, as Docs identifies her: her e-mail on her instance, never the e-mail alone */
  const authorOf = (f: FileData) => (f.author ? { authorEmail: f.author.email, authorInstance: f.author.instance } : {})
  /**
   * The stack omits the e-mail of a member it has none for. Docs knows an author by her instance and her e-mail
   * together: without the e-mail nobody can tell who she is, and her gesture is refused as an unknown author's.
   * Judging it in the name of the owner of the instance instead would give a member the rights of the owner.
   */
  const unnamed = (f: FileData) => !!f.author && !f.author.email
  const applyAs = (f: FileData, externalId: string, gesture: Gesture): Promise<GestureResult> =>
    unnamed(f) ? Promise.resolve('forbidden') : docs.applyGesture(externalId, gesture)

  const roleOf = async (sub: string, docId: string) => {
    try {
      return (await docs.getDocument(sub, docId)).userRole
    } catch (err) {
      if (err instanceof DocsError) return null
      throw err
    }
  }

  /** The id a file claims to point to goes into paths of Docs: only the shape of an id passes. */
  const pointerOf = (f: FileData): string | null => {
    const id = meta(f, 'externalId')
    if (id && !SAFE_ID.test(id)) {
      logger.warn({ fileId: f.id }, 'a pointer whose externalId is not an id: ignored')
      return null
    }
    return id
  }

  const withPointer = (handler: (f: FileEvent, externalId: string) => Promise<void>): Handler => async (event) => {
    const parsed = parse(file, event)
    const f: FileEvent = { ...parsed, updated_at: parsed.updated_at ?? event.time ?? new Date().toISOString() }
    const externalId = pointerOf(f)
    if (!externalId || own(f)) return
    await handler(f, externalId)
  }

  /** The drive already holds a grant on the document: it gives its members the access, so it vouches for the pointer. */
  const driveHolds = async (externalId: string, drive: string | null): Promise<boolean> => {
    if (!drive) return false
    const info = await documentOf(docs, externalId)
    return !!info?.grants.some((g) => g.source_kind === 'shared_drive' && g.source_id === drive)
  }

  /**
   * A pointer written by a person is not proof that she may read the document it names. A copy of it is made, and
   * the drive gets a grant on the copy, only when the person who did the gesture reads the document, or the drive of
   * the file already holds a grant on it (the rule of the organizations, and of a member Docs does not know yet).
   * The stack names as `actor` the owner of the instance, and as `author` the member of her drive who wrote: the
   * author's right counts. Docs knows her by e-mail, in the people of the document.
   */
  const mayGrant = async (f: FileEvent, externalId: string, viaDrive: string | null): Promise<boolean> => {
    if (unnamed(f)) return false
    if (f.author) {
      const email = f.author.email!.toLowerCase()
      const info = await documentOf(docs, externalId)
      if (info && [...info.owners, ...info.accessors].some((p) => p.email?.toLowerCase() === email)) return true
    } else if (f.actor && (await roleOf(f.actor.sub, externalId)) !== null) return true
    return driveHolds(externalId, viaDrive)
  }

  /** Who a copy is made for: the one who copied, else an owner of the source (an organization instance has no actor). */
  const copierOf = async (f: FileEvent, externalId: string): Promise<string | null> => {
    if (f.actor) return f.actor.sub
    const info = await documentOf(docs, externalId)
    return info?.owners.find((o) => o.sub)?.sub ?? null
  }

  /**
   * The copy of the document that a file copied in Drive stands for, made once per key, and the pointer of the
   * file ensured to it (only if the file is still there: it may have moved). Null when there is none: the file
   * then goes, it would open the original.
   */
  const takeCopy = async (f: FileEvent, externalId: string, key: string, viaDrive: string | null): Promise<string | null> => {
    if (!(await mayGrant(f, externalId, viaDrive))) {
      // In the trash, not destroyed: the person can take it out if it was a mistake
      logger.warn({ fileId: f.id, externalId }, 'a copy of a document nobody here may read: the file goes to the trash')
      await pointers.send([{ op: 'trash', instance: f.instance, externalId, fileId: f.id }])
      return null
    }
    const sub = await copierOf(f, externalId)
    if (!sub) {
      logger.warn({ fileId: f.id, externalId }, 'a copy of a document nobody owns: the file is removed')
      await pointers.send([{ op: 'remove', instance: f.instance, externalId, fileId: f.id }])
      return null
    }
    const title = titleOf(f.name, options.suffix)
    // Docs makes the copy in the name of the author when there is one: her rights, her document
    let copy: { id: string; created: boolean } | null
    try {
      copy = await docs.copy(externalId, { key, sub, title, ...authorOf(f) })
    } catch (err) {
      const refused = (branch: string) => {
        logger.warn({ fileId: f.id, externalId, branch }, 'Docs refused the copy: the file goes to the trash')
        return pointers.send([{ op: 'trash', instance: f.instance, externalId, fileId: f.id }]).then(() => null)
      }
      // The key names the copy of another document, or of another person: the file no longer points to its source
      if (err instanceof DocsError && err.status === 409 && err.reason === 'key_mismatch') return refused('key_mismatch')
      // Docs refusing is final, with or without an author (MOV-21). A 403 without its reason is not Docs (an
      // ingress, a proxy): retried, and the copy left alone
      if (err instanceof DocsError && err.status === 403 && err.reason === 'forbidden') return refused('forbidden')
      if (!(f.author && err instanceof DocsError)) throw err
      if (!(err.status === 404 && err.reason === 'no_user')) throw err
      // Docs has no account for her instance. The copy is made in the name of the owner of the source, and only when
      // the drive of the file already holds a grant on the source and the copy lands in that same drive.
      if (!f.drive_id) return refused('no_account_no_drive')
      if (!(await driveHolds(externalId, f.drive_id))) return refused('no_account_no_grant')
      const owner = (await documentOf(docs, externalId))?.owners.find((o) => o.sub)?.sub
      if (!owner) return refused('no_account_no_owner')
      logger.warn({ fileId: f.id, externalId, drive: f.drive_id, branch: 'no_account_owner_fallback' }, 'no Docs account for the author: the copy is made in the name of the owner of the source')
      try {
        copy = await docs.copy(externalId, { key, sub: owner, title })
      } catch (fallbackErr) {
        if (fallbackErr instanceof DocsError && fallbackErr.status === 409 && fallbackErr.reason === 'key_mismatch') return refused('key_mismatch')
        throw fallbackErr
      }
    }
    if (!copy) {
      // Marked for good, it would open a document that is gone
      logger.warn({ fileId: f.id, externalId }, 'a copy of a document that is gone: the file is removed')
      await pointers.send([{ op: 'remove', instance: f.instance, externalId, fileId: f.id }])
      return null
    }
    await pointers.send([{ op: 'ensure', instance: f.instance, externalId: copy.id, fileId: f.id, name: pointerName(title, options.suffix), role: 'owner', onlyIfExists: true }], f.updated_at)
    // Writing a file that exists emits no file.created: the drive gets its grant here (C2)
    if (f.drive_id) await grantDrive(copy.id, f.instance, f.drive_id, f.updated_at, f.drive_name)
    return copy.id
  }

  const copyKey = (f: FileEvent) => `${f.instance}:${f.id}`

  /**
   * The copy of a pointer keeps the externalId of its source until the service ensures it: a gesture on it aims at
   * the copy. A copy moved to another instance before that is the file copied from `from`, and in the drive it left.
   */
  const withGesture = (
    handler: (f: FileEvent, externalId: string) => Promise<void>,
    keyOf = copyKey,
    driveOf = (f: FileEvent): string | null => f.drive_id || null
  ): Handler =>
    withPointer(async (f, externalId) => {
      if (!meta(f, 'externalCopyOf')) return handler(f, externalId)
      const copyId = await takeCopy(f, externalId, keyOf(f), driveOf(f))
      if (!copyId) return
      // The one who copies owns the copy
      await handler({ ...f, metadata: { ...f.metadata, externalRole: 'owner' } }, copyId)
    })

  return {
    // A pointer the service wrote in a shared drive gives the drive its grant (C2)
    [DRIVE.fileCreated]: async (event) => {
      const f = parse(file, event)
      const externalId = pointerOf(f)
      if (!externalId) return
      if (own(f)) {
        // The service wrote it itself, for a document it knows: there is nothing to check
        if (f.drive_id) await grantDrive(externalId, f.instance, f.drive_id, f.updated_at ?? event.time ?? new Date().toISOString(), f.drive_name)
        return
      }
      // Written by hand (an upload with the metadata): kept if its owner may read the document
      if (!f.actor) return
      if (await roleOf(f.actor.sub, externalId)) await pointers.reconcile([{ sub: f.actor.sub, instance: f.instance }], externalId)
      else logger.warn({ fileId: f.id, externalId }, 'a pointer to a document the person cannot read')
    },
    // A copy in Drive is a new document, owned by the one who copies (M5, M6)
    [DRIVE.fileCopied]: withPointer(async (f, externalId) => {
      await takeCopy(f, externalId, copyKey(f), f.drive_id || null)
    }),
    // Renamed in Drive: the title of Docs follows when the person may edit (R2), else the name comes back (R3)
    [DRIVE.fileUpdated]: withGesture(async (f, externalId) => {
      const info = await documentOf(docs, externalId)
      // Renamed to the bare suffix: Docs refuses an empty title, the name before stands for it
      const blank = !titleOf(f.name, options.suffix).trim()
      const title = blank ? titleOf(f.from?.name ?? '', options.suffix).trim() || 'Sans titre' : titleOf(f.name, options.suffix)
      // The stack suffixes a name taken in its folder, "A (2)": that suffix is not a title, but only when the
      // name before was the title without it. Else it is what the person typed, "Budget (2026)".
      const stripped = title.replace(/ \(\d{1,2}\)$/, '')
      const comparable = f.from?.name !== undefined && stripped === titleOf(f.from.name, options.suffix) ? stripped : title
      if (!info) return
      const nameBack = () => pointers.send([{ op: 'ensure', instance: f.instance, externalId, fileId: f.id, name: pointerName(info.title, options.suffix), role: meta(f, 'externalRole') ?? undefined, onlyIfExists: true }])
      if (comparable === info.title) {
        if (blank) return nameBack()
        // Nothing changes, but the date is kept: an older rename delivered after it must not win
        if (f.actor || f.author) await applyAs(f, externalId, { field: 'title', asOf: f.updated_at, sub: f.actor?.sub, ...authorOf(f), title: info.title })
        return
      }
      if (f.actor || f.author) {
        const done = await applyAs(f, externalId, { field: 'title', asOf: f.updated_at, sub: f.actor?.sub, ...authorOf(f), title })
        if (done === 'gone') logger.info({ externalId }, 'the title of a document that is gone')
        if (done !== 'forbidden') return // document.updated renames every pointer
      }
      await nameBack()
    }),
    [DRIVE.fileMoved]: withGesture(async (f, externalId) => {
      const from = f.from
      if (!from) return
      const left = from.drive_id || null
      const arrived = f.drive_id || null
      if (left === arrived) return // within a drive or a Drive: nothing changes in Docs (S15)
      // One call to Docs: the date, the right of the person (only an owner or an administrator takes a document
      // in or out of a shared drive, S11, S14), the grant of the drive left (S3, S12: grant.deleted brings its
      // members' pointers in step) and the grant of the drive arrived in (C2). An older move changes nothing.
      // Without a person (an organization instance) Docs takes the move only from a drive that holds the document,
      // by its dates of the drives. A move it cannot prove yet is delivered again while it is young, an older move
      // that brings the proof being on its way; past ten seconds it is given up, without a grant, as a retry holds a
      // slot of the queue for everyone. If the older move is lost, the pointer stays in the drive it arrived in,
      // without a grant: nothing brings it back, not even the night.
      let taken: GestureResult
      try {
        taken = await applyAs(f, externalId, {
          field: 'move',
          asOf: f.updated_at,
          sub: f.actor?.sub,
          ...authorOf(f),
          left: left ?? undefined,
          arrived: arrived ? { source_id: arrived, owner_instance: f.instance, name: f.drive_name || arrived, ...arrivalMembers(f, logger) } : undefined
        })
      } catch (err) {
        if (!(err instanceof DocsError && err.status === 403 && err.reason === 'unproven')) throw err
        // From the first try of this gesture, not from its date: a late queue still gives it its tries
        const key = `${f.instance}:${f.id}:${f.updated_at}`
        const now = Date.now()
        for (const [k, at] of firstTries) if (now - at > UNPROVEN_RETRY_MS * 6) firstTries.delete(k)
        const first = firstTries.get(key) ?? now
        firstTries.set(key, first)
        if (now - first < UNPROVEN_RETRY_MS) throw err
        firstTries.delete(key)
        logger.warn({ fileId: f.id, externalId, left, arrived }, 'a move Docs could not prove within ten seconds: given up, without a grant')
        return
      }
      if (taken === 'gone') logger.info({ externalId }, 'the move of a document that is gone')
      if (taken === 'stale' || taken === 'gone') return
      const role = meta(f, 'externalRole') ?? undefined
      // A blank name is refused by the stack: the pointer would be lost on both instances
      const name = f.name.trim() ? f.name : pointerName((await documentOf(docs, externalId))?.title ?? '', options.suffix)
      if (taken === 'forbidden') {
        logger.info({ externalId, instance: f.instance }, 'move refused: the pointer goes back')
        const back = { op: 'ensure' as const, instance: from.instance, externalId, name, role, dirId: from.dir_id }
        if (from.instance === f.instance) await pointers.send([{ ...back, fileId: f.id }])
        else await pointers.send([{ op: 'remove', instance: f.instance, externalId, fileId: f.id }, back])
        return
      }
      if (from.instance !== f.instance) {
        // The stack copies no metadata to another instance: the pointer takes them back
        await pointers.send([{ op: 'ensure', instance: f.instance, externalId, fileId: f.id, name, role: arrived ? undefined : role }], f.updated_at)
      }
      if (!arrived && f.actor) await pointers.reconcile([{ sub: f.actor.sub, instance: f.instance }], externalId)
    }, (f) => (f.from ? `${f.from.instance}:${f.from.id}` : copyKey(f)), (f) => f.from?.drive_id || f.drive_id || null),
    // Only the owner trashes a document (T1); anyone else gets the pointer back (T3, T7)
    [DRIVE.fileTrashed]: withGesture(async (f, externalId) => {
      const restore = () => pointers.send([{ op: 'restore', instance: f.instance, externalId, fileId: f.id }])
      // With an author Docs judges her; else the role the pointer carries is the owner's
      if (!f.actor && !f.author) return restore()
      if (!f.author && meta(f, 'externalRole') !== 'owner') return restore()
      const done = await applyAs(f, externalId, { field: 'trash', asOf: f.updated_at, sub: f.actor?.sub, ...authorOf(f) })
      if (done === 'forbidden') await restore()
      if (done === 'gone') logger.info({ externalId }, 'the trash of a document that is gone')
    }),
    [DRIVE.fileRestored]: withGesture(async (f, externalId) => {
      if (!f.actor && !f.author) return
      const done = await applyAs(f, externalId, { field: 'restore', asOf: f.updated_at, sub: f.actor?.sub, ...authorOf(f) })
      if (done === 'forbidden') logger.warn({ externalId }, 'Docs refused the restore')
    }),
    // Nothing is kept: a destroyed pointer is simply gone
    [DRIVE.fileDestroyed]: async () => {}
  }

  async function grantDrive(docId: string, instance: string, sharingId: string, asOf: string, name?: string) {
    // grant.created asks the stack for the members of the drive; Docs refuses a grant older than the last move
    await docs.ensureDriveGrant(docId, { sourceId: sharingId, name: name || sharingId, ownerInstance: instance, role: 'editor', asOf })
  }
}
