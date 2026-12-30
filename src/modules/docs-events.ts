import { z } from 'zod'
import type { Logger } from 'pino'
import { MalformedEventError, type Incoming } from '../events/envelope.ts'
import { DOCS } from '../events/topology.ts'
import type { Handler } from '../events/router.ts'
import type { Docs, DocumentInfo, Grant, Person } from '../product/port.ts'
import { DocsError } from '../product/port.ts'
import type { Directory } from '../directory/directory.ts'
import type { Grants } from './grants/grants.ts'
import { asHost, pointerName,type PointerOptions, type Pointers, type Who } from './pointers/reconcile.ts'

const document = z.object({
  id: z.string().min(1),
  title: z.string().nullable().default(''),
  parent_id: z.string().nullable().optional(),
  creator: z.string().nullable().optional(),
  placement: z.object({ instance: z.string().min(1), dir_id: z.string().min(1), proof: z.string().optional() }).optional()
})

const access = z.object({
  document_id: z.string().min(1),
  sub: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  workplace_fqdn: z.string().nullable().optional(),
  managed: z.boolean().optional(),
  by_grant: z.boolean().optional(),
  placed: z.boolean().optional()
})

const person = z.object({ sub: z.string().nullable(), email: z.string().nullable(), workplace_fqdn: z.string().nullable().optional() })

const grant = z.object({
  document_id: z.string().min(1),
  grant_id: z.string().min(1),
  source_kind: z.string(),
  source_id: z.string(),
  organization_id: z.string().nullable().optional(),
  external_id: z.string().nullable().optional(),
  owner_instance: z.string().nullable().optional(),
  role: z.string(),
  members: z.array(person).optional()
})

export const parse = <T>(schema: z.ZodType<T>, event: Incoming): T => {
  const parsed = schema.safeParse(event.payload)
  if (!parsed.success) throw new MalformedEventError(`${event.type}: ${parsed.error.message}`)
  return parsed.data
}

const people = (list: { sub: string | null; email: string | null; workplace_fqdn?: string | null }[]): Who[] =>
  // Docs sends an empty sub for a member it knows by e-mail only (the members of a drive)
  list.map((p) => ({ sub: p.sub || null, email: p.email, instance: p.workplace_fqdn ?? null }))

/** The document, or null when Docs no longer has it: a 404 with a JSON body, not a page of a route it lacks. */
export const documentOf = async (docs: Docs, id: string): Promise<DocumentInfo | null> => {
  try {
    return await docs.document(id)
  } catch (err) {
    if (err instanceof DocsError && err.status === 404 && err.json) return null
    throw err
  }
}

/** Everyone who may hold a pointer of the document: Docs lists its owners apart from the other people. */
const everyone = (info: DocumentInfo, list: Person[]) => people([...info.owners, ...list])

/** The pointers of the shared drives holding a document. */
const drivePointers = (info: DocumentInfo) =>
  info.grants.filter((g) => g.source_kind === 'shared_drive' && g.owner_instance)

export const docsRoutes = (deps: {
  docs: Docs
  pointers: Pointers
  grants: Grants
  directory: Directory
  options: PointerOptions
  logger: Logger
}): Record<string, Handler> => {
  const { docs, pointers, grants, directory, options } = deps

  const toGrant = (g: z.infer<typeof grant>): Grant => ({
    id: g.grant_id,
    document_id: g.document_id,
    source_kind: g.source_kind,
    source_id: g.source_id,
    organization_id: g.organization_id ?? null,
    external_id: g.external_id ?? null,
    owner_instance: g.owner_instance ?? null,
    role: g.role as Grant['role']
  })

  /** Trash or restore the owners' pointers and the drive pointers, then bring everyone of the tree in step. */
  const trashOrRestore = async (id: string, op: 'trash' | 'restore') => {
    const info = await documentOf(docs, id)
    if (!info) return
    const items = [
      ...info.owners.filter((o) => o.workplace_fqdn).map((o) => ({ op, instance: o.workplace_fqdn!, externalId: id })),
      ...drivePointers(info).map((g) => ({ op, instance: g.owner_instance!, externalId: id, scope: 'drive' as const }))
    ]
    await pointers.send(items)
    await pointers.reconcile(everyone(info, info.tree_accessors), id)
  }

  return {
    [DOCS.documentCreated]: async (event) => {
      const doc = parse(document, event)
      const creator = doc.creator ?? event.actor
      if (!creator || (doc.parent_id ?? null) !== null) return // a subpage: nothing for anyone
      if (!doc.placement) {
        await pointers.reconcile([{ sub: creator }], doc.id)
        return
      }
      // Created from Drive: the pointer goes where the creator was, in a shared
      // drive only if they write to it, else in their Docs folder
      const info = await documentOf(docs, doc.id)
      const owner = info?.owners.find((o) => o.sub === creator)
      const known = owner?.workplace_fqdn || (owner?.email ? await directory.locate(owner.email) : null)
      // The host as the stack takes it: the directory may write it otherwise than Drive
      const home = known ? asHost(known) : null
      if (!home) {
        await pointers.reconcile([{ sub: creator, email: owner?.email }], doc.id)
        return
      }
      const name = pointerName(doc.title ?? '', options.suffix)
      if (asHost(doc.placement.instance) === home) {
        await pointers.send([{ op: 'ensure', instance: home, externalId: doc.id, name, role: 'owner', dirId: doc.placement.dir_id, proof: doc.placement.proof }])
        return
      }
      await pointers.send([
        {
          op: 'ensure',
          instance: doc.placement.instance,
          externalId: doc.id,
          name,
          dirId: doc.placement.dir_id,
          proof: doc.placement.proof,
          member: home,
          fallback: { instance: home, folder: options.folder }
        }
      ])
    },
    [DOCS.documentUpdated]: async (event) => {
      const doc = parse(document, event)
      const info = await documentOf(docs, doc.id)
      if (!info) return
      const name = pointerName(info.title, options.suffix)
      await pointers.send(drivePointers(info).map((g) => ({ op: 'ensure' as const, instance: g.owner_instance!, externalId: doc.id, name, onlyIfExists: true, scope: 'drive' as const })))
      await pointers.reconcile(everyone(info, info.accessors), doc.id)
    },
    [DOCS.documentMoved]: async (event) => {
      const doc = parse(document, event)
      const info = await documentOf(docs, doc.id)
      // Docs brings the accesses the grants give back itself (M4)
      if (info) await pointers.reconcile(everyone(info, info.tree_accessors), doc.id)
    },
    [DOCS.documentTrashed]: async (event) => trashOrRestore(parse(document, event).id, 'trash'),
    [DOCS.documentRestored]: async (event) => trashOrRestore(parse(document, event).id, 'restore'),
    // Destroyed for good: the pointers left go at the next resynchronisation
    [DOCS.documentDeleted]: async () => {},
    [DOCS.accessCreated]: async (event) => {
      const a = parse(access, event)
      // Creator of a document created from Drive: only its creation may write the pointer, the stack drops the
      // folder and the proof once one exists
      if (!a.placed) await accessChanged(a)
    },
    [DOCS.accessUpdated]: async (event) => accessChanged(parse(access, event)),
    // A managed access also goes when its person leaves the document, with no grant event after it (MBR-11)
    [DOCS.accessDeleted]: async (event) => accessChanged(parse(access, event), true),
    [DOCS.invitationCreated]: async () => {},
    [DOCS.invitationDeleted]: async () => {},
    [DOCS.grantCreated]: async (event) => grants.sync(toGrant(parse(grant, event))),
    [DOCS.grantUpdated]: async (event) => grants.sync(toGrant(parse(grant, event))),
    [DOCS.grantDeleted]: async (event) => {
      const g = parse(grant, event)
      await pointers.reconcile(people(g.members ?? []), g.document_id)
    }
  }

  async function accessChanged(a: z.infer<typeof access>, deleted = false) {
    // The grant that posed it, or took it back (by_grant), brings its people in step in one batch, after Docs
    // committed the change. A managed access a person leaves has no grant event after it: it is brought in step here
    if ((a.managed && !deleted) || a.by_grant || !a.sub) return
    await pointers.reconcile([{ sub: a.sub, email: a.email ?? null, instance: a.workplace_fqdn ?? null }], a.document_id)
  }
}
