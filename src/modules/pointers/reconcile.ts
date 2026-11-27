import type { Logger } from 'pino'
import type { Directory } from '../../directory/directory.ts'
import type { Docs, DriveGrantRef } from '../../product/port.ts'
import { chunk } from '../../stack/commands.ts'
import type { PointerItem, Stack, StackPointer } from '../../stack/port.ts'

export interface PointerOptions {
  suffix: string
  mime: string
  folder: string
  app: string
  batchSize: number
}

/** The file name of a pointer: the title of the document, made safe for a file. */
export const pointerName = (title: string, suffix: string): string => {
  const base = (title || 'Sans titre').replace(/[/\\\x00]/g, '-').trim().slice(0, 200)
  return `${base || 'Sans titre'}${suffix}`
}

/** The title a pointer name stands for: the stack suffixes a name taken in its folder, "A (2)". */
export const titleOf = (name: string, suffix: string): string =>
  name.endsWith(suffix) ? name.slice(0, -suffix.length) : name

const sameName = (current: string, wanted: string, suffix: string) =>
  current === wanted || titleOf(current, suffix).replace(/ \(\d+\)$/, '') === titleOf(wanted, suffix)

/** A person to bring in step; the instance is looked up when missing. */
export interface Who {
  sub: string | null
  email?: string | null
  instance?: string | null
}

export interface Pointers {
  /**
   * Brings the personal pointers of people to their entry points in Docs.
   * Within the tree of a document, only that tree is written; without it,
   * every pointer of their instances is compared, and the extra ones removed.
   */
  reconcile(people: Who[], within?: string): Promise<void>
  send(items: Omit<PointerItem, 'asOf'>[]): Promise<void>
}

export const createPointers = (deps: {
  docs: Docs
  stack: Stack
  directory: Directory
  options: PointerOptions
  logger: Logger
}): Pointers => {
  const { docs, stack, directory, options, logger } = deps

  const send = async (items: Omit<PointerItem, 'asOf'>[], asOf = new Date().toISOString()) => {
    if (items.length > 0) await stack.send(items.map((it) => ({ ...it, asOf })))
  }

  const reconcile = async (people: Who[], within?: string) => {
    // Docs knows a person by sub or by e-mail: the members of a drive come by e-mail
    const byKey = new Map<string, Who>()
    for (const who of people) {
      const key = who.sub ?? who.email?.toLowerCase()
      if (key && !byKey.has(key)) byKey.set(key, who)
    }
    for (const group of chunk([...byKey.entries()], options.batchSize)) {
      // Everything sent is what was read from here on
      const asOf = new Date().toISOString()
      const results = await docs.entryPoints(group.map(([key]) => key), within)

      const instances = new Map<string, string>()
      for (const [key, who] of group) {
        const result = results[key]
        if (!result) continue
        const instance = who.instance || result.workplace_fqdn || (who.email ? await directory.locate(who.email) : null)
        if (instance) instances.set(key, instance)
        else logger.warn({ person: key }, 'no instance for a person: no pointers')
      }

      // A member of a shared drive holding the document sees it there (S2)
      const drives = new Map<string, Set<string>>()
      const membersOf = async (ref: DriveGrantRef) => {
        const key = `${ref.owner_instance}/${ref.source_id}`
        if (!drives.has(key)) {
          const drive = ref.owner_instance ? await stack.drive(ref.owner_instance, ref.source_id) : null
          drives.set(key, new Set((drive?.members ?? []).filter((m) => m.status === 'ready').map((m) => m.instance)))
        }
        return drives.get(key)!
      }

      const current = within ? null : await stack.pointers([...instances.values()])
      const items: Omit<PointerItem, 'asOf'>[] = []
      for (const [key, instance] of instances) {
        const result = results[key]!
        const mine = new Map<string, StackPointer[]>()
        for (const p of current?.get(instance) ?? []) {
          if (p.mime !== options.mime) continue
          mine.set(p.externalId, [...(mine.get(p.externalId) ?? []), p])
        }
        const kept = new Set<string>()
        for (const ep of result.entry_points) {
          let inDrive = false
          for (const ref of ep.drives) if ((await membersOf(ref)).has(instance)) inDrive = true
          if (inDrive) {
            items.push({ op: 'remove', instance, externalId: ep.id })
            continue
          }
          // The owner's pointer of a document in the trash of Docs stays in the trash of Drive (T2)
          if (ep.deleted) {
            if (ep.role === 'owner') kept.add(ep.id)
            else items.push({ op: 'remove', instance, externalId: ep.id })
            continue
          }
          kept.add(ep.id)
          const name = pointerName(ep.title, options.suffix)
          const existing = mine.get(ep.id)?.[0]
          if (current && existing && sameName(existing.name, name, options.suffix) && (existing.role ?? null) === ep.role) continue
          items.push({ op: 'ensure', instance, externalId: ep.id, name, role: ep.role })
        }
        for (const id of result.others) items.push({ op: 'remove', instance, externalId: id })
        for (const [externalId, files] of mine) {
          // Not an entry point any more, or a second file for the same document
          const extra = kept.has(externalId) ? files.slice(1) : files
          for (const f of extra) items.push({ op: 'remove', instance, externalId, fileId: f.fileId })
        }
      }
      await send(items, asOf)
    }
  }

  return { reconcile, send: (items) => send(items) }
}
