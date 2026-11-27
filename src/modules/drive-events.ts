import { z } from 'zod'
import type { Logger } from 'pino'
import { DRIVE } from '../events/topology.ts'
import type { Handler } from '../events/router.ts'
import type { Docs } from '../product/port.ts'
import { DocsError } from '../product/port.ts'
import type { Stack, StackPointer } from '../stack/port.ts'
import { parse } from './docs-events.ts'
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
  from: z
    .object({ id: z.string(), instance: z.string(), dir_id: z.string().optional(), drive_id: z.string().optional() })
    .optional()
})
type FileEvent = z.infer<typeof file>

const meta = (f: FileEvent, key: string): string | null => {
  const v = f.metadata?.[key]
  return typeof v === 'string' && v ? v : null
}

const MAY_MOVE_ACROSS_DRIVES = new Set(['owner', 'administrator'])

/**
 * What people do to the pointers in Drive. The writes of the service itself
 * (`written_by`) are its echo. A gesture whose file no longer is in the state
 * the event tells is an older one, delivered late: it changes nothing.
 */
export const driveRoutes = (deps: {
  docs: Docs
  stack: Stack
  pointers: Pointers
  options: PointerOptions
  logger: Logger
}): Record<string, Handler> => {
  const { docs, stack, pointers, options, logger } = deps

  const own = (f: FileEvent) => f.written_by === options.app

  /** The pointer file as the stack holds it now, or null. */
  const now = async (f: FileEvent): Promise<StackPointer | null> =>
    (await stack.pointers([f.instance])).get(f.instance)?.find((p) => p.fileId === f.id) ?? null

  const roleOf = async (sub: string, docId: string) => {
    try {
      return (await docs.getDocument(sub, docId)).userRole
    } catch (err) {
      if (err instanceof DocsError) return null
      throw err
    }
  }

  const withPointer = (handler: (f: FileEvent, externalId: string) => Promise<void>): Handler => async (event) => {
    const f = parse(file, event)
    const externalId = meta(f, 'externalId')
    if (!externalId || own(f)) return
    await handler(f, externalId)
  }

  return {
    // A pointer the service wrote in a shared drive gives the drive its grant (C2)
    [DRIVE.fileCreated]: async (event) => {
      const f = parse(file, event)
      const externalId = meta(f, 'externalId')
      if (!externalId) return
      if (own(f)) {
        if (f.drive_id) await grantDrive(externalId, f.instance, f.drive_id)
        return
      }
      // Written by hand (an upload with the metadata): kept if its owner may read the document
      if (!f.actor) return
      if (await roleOf(f.actor.sub, externalId)) await pointers.reconcile([{ sub: f.actor.sub, instance: f.instance }], externalId)
      else logger.warn({ fileId: f.id, externalId }, 'a pointer to a document the person cannot read')
    },
    // A copy in Drive is a new document, owned by the one who copies (M5, M6)
    [DRIVE.fileCopied]: withPointer(async (f, externalId) => {
      if (!f.actor) return
      const current = await now(f)
      if (!current || current.externalId !== externalId) return // already turned into its own document
      const copy = await docs.duplicate(f.actor.sub, externalId)
      const title = titleOf(f.name, options.suffix)
      await docs.updateTitle(f.actor.sub, copy.id, title)
      await pointers.send([{ op: 'ensure', instance: f.instance, externalId: copy.id, fileId: f.id, name: pointerName(title, options.suffix), role: 'owner' }])
    }),
    // Renamed in Drive: the title of Docs follows when the person may edit (R2), else the name comes back (R3)
    [DRIVE.fileUpdated]: withPointer(async (f, externalId) => {
      const current = await now(f)
      if (!current || current.name !== f.name) return
      const info = await docs.document(externalId).catch((err: unknown) => {
        if (err instanceof DocsError && err.status === 404) return null
        throw err
      })
      if (!info || titleOf(f.name, options.suffix).replace(/ \(\d+\)$/, '') === info.title) return
      if (f.actor) {
        try {
          await docs.updateTitle(f.actor.sub, externalId, titleOf(f.name, options.suffix))
          return // document.updated renames every pointer
        } catch (err) {
          if (!(err instanceof DocsError)) throw err
        }
      }
      await pointers.send([{ op: 'ensure', instance: f.instance, externalId, fileId: f.id, name: pointerName(info.title, options.suffix), role: meta(f, 'externalRole') ?? undefined, onlyIfExists: true }])
    }),
    [DRIVE.fileMoved]: withPointer(async (f, externalId) => {
      const from = f.from
      if (!from) return
      const left = from.drive_id || null
      const arrived = f.drive_id || null
      if (left === arrived) return // within a drive or a Drive: nothing changes in Docs (S15)
      const role = meta(f, 'externalRole') ?? undefined
      // Only an owner or an administrator takes a document in or out of a shared drive (S11, S14);
      // between two drives of an organization nobody's role is known: Drive checked both
      if (f.actor && !MAY_MOVE_ACROSS_DRIVES.has((await roleOf(f.actor.sub, externalId)) ?? '')) {
        logger.info({ externalId, instance: f.instance }, 'move refused: the pointer goes back')
        const back = { op: 'ensure' as const, instance: from.instance, externalId, name: f.name, role, dirId: from.dir_id }
        if (from.instance === f.instance) await pointers.send([{ ...back, fileId: f.id }])
        else await pointers.send([{ op: 'remove', instance: f.instance, externalId, fileId: f.id }, back])
        return
      }
      if (from.instance !== f.instance) {
        // The stack copies no metadata to another instance: the pointer takes them back
        await pointers.send([{ op: 'ensure', instance: f.instance, externalId, fileId: f.id, name: f.name, role: arrived ? undefined : role }])
      }
      if (left) {
        // Its members lose what they held from the drive (S3, S12): grant.deleted brings their pointers in step
        for (const g of await docs.grants({ kind: 'shared_drive', id: left })) {
          if (g.document_id === externalId) await docs.deleteGrant(externalId, g.id)
        }
      }
      if (arrived) await grantDrive(externalId, f.instance, arrived)
      else if (f.actor) await pointers.reconcile([{ sub: f.actor.sub, instance: f.instance }], externalId)
    }),
    // Only the owner trashes a document (T1); anyone else gets the pointer back (T3, T7)
    [DRIVE.fileTrashed]: withPointer(async (f, externalId) => {
      const current = await now(f)
      if (!current?.trashed) return
      const restore = () => pointers.send([{ op: 'restore', instance: f.instance, externalId, fileId: f.id }])
      if (!f.actor || meta(f, 'externalRole') !== 'owner') return restore()
      try {
        await docs.trash(f.actor.sub, externalId)
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        await restore()
      }
    }),
    [DRIVE.fileRestored]: withPointer(async (f, externalId) => {
      const current = await now(f)
      if (!current || current.trashed || !f.actor) return
      try {
        const doc = await docs.getDocument(f.actor.sub, externalId)
        if (doc.deleted) await docs.restore(f.actor.sub, externalId)
      } catch (err) {
        if (!(err instanceof DocsError)) throw err
        logger.warn({ externalId, status: err.status }, 'Docs refused the restore')
      }
    }),
    // Nothing is kept: a destroyed pointer is simply gone
    [DRIVE.fileDestroyed]: async () => {}
  }

  async function grantDrive(docId: string, instance: string, sharingId: string) {
    const drive = await stack.drive(instance, sharingId)
    if (!drive) return
    // grant.created gives its members their access
    await docs.ensureDriveGrant(docId, { sourceId: sharingId, name: drive.name || sharingId, ownerInstance: instance, role: 'editor' })
  }
}
