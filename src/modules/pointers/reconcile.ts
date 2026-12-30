import { domainToASCII } from 'node:url'
import type { Logger } from 'pino'
import type { Directory } from '../../directory/directory.ts'
import type { Docs, EntryPoints } from '../../product/port.ts'
import { DocsError } from '../../product/port.ts'
import { chunk, MAX_SYNC_WANTED, pairedWithRemove } from '../../stack/commands.ts'
import type { PointerItem, Stack, StackItem, SyncItem, WantedPointer } from '../../stack/port.ts'

export interface PointerOptions {
  suffix: string
  mime: string
  folder: string
  app: string
  batchSize: number
}

/** The file name of a pointer: the title of the document, made safe for a file. */
export const pointerName = (title: string, suffix: string): string => {
  // Cut by code points, then no space before the suffix: the name reads back as the same title
  const base = Array.from((title || 'Sans titre').replace(/[/\\\x00]/g, '-').trim()).slice(0, 200).join('').trimEnd()
  return `${base || 'Sans titre'}${suffix}`
}

/** The title a pointer name stands for: the stack suffixes a name taken in its folder, "A (2)". */
export const titleOf = (name: string, suffix: string): string =>
  name.endsWith(suffix) ? name.slice(0, -suffix.length) : name

const sameHost = (a: string, b: string) => normalize(a) === normalize(b)
/** A host, with a port when the instance has one: what drive.pointer.batch takes as an instance */
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i
/** The instance as the stack names it, an unicode domain in punycode, or null when it is no host */
export const asHost = (instance: string): string | null => {
  const [, host = '', port = ''] = /^([^:]*)(:\d{1,5})?$/.exec(instance) ?? []
  // domainToASCII stops at a "/" or a "?" without a word: no such character may reach it
  const ascii = host && !/[\s/?#@\\]/.test(host) ? domainToASCII(host) : ''
  return ascii && HOST.test(ascii + port) ? ascii + port : null
}
const normalize = (instance: string) => instance.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase()

/** A person to bring in step; the instance is looked up when missing. */
export interface Who {
  sub: string | null
  email?: string | null
  instance?: string | null
  /** The owner of the instance, named by it alone: the sub of the stack is not the one of Docs */
  owner?: boolean
}

/** A command before the service stamps it with the time it read what it brings. */
export type Command = Omit<PointerItem, 'asOf'> | Omit<SyncItem, 'asOf'>

export interface Pointers {
  /**
   * Brings the personal pointers of people to their entry points in Docs.
   * Within the tree of a document, only that tree is written; without it, one
   * sync per person tells the stack the pointers they are to hold, and it
   * removes the others. Resolves to the number of syncs left out, longer than the stack takes.
   */
  reconcile(people: Who[], within?: string): Promise<number>
  /** The commands of a gesture carry its date as `asOf`, the sending time otherwise */
  send(items: Command[], asOf?: string): Promise<void>
}

export const createPointers = (deps: {
  docs: Docs
  stack: Stack
  directory: Directory
  options: PointerOptions
  logger: Logger
}): Pointers => {
  const { docs, stack, directory, options, logger } = deps

  const send = async (items: Command[], asOf = new Date().toISOString()) => {
    // Every command goes through here: an instance that is no host never reaches the stack
    const kept: Command[] = []
    let previousKept = false
    items.forEach((it, i) => {
      const instance = asHost(it.instance)
      if (instance) kept.push({ ...it, instance })
      else logger.warn({ instance: it.instance }, 'a command for an instance that is no host: dropped')
      // A remove sent without its move back takes the pointer out of both instances
      if (!instance && previousKept && pairedWithRemove(it, items[i - 1])) kept.pop()
      previousKept = !!instance
    })
    if (kept.length > 0) await stack.send(kept.map((it) => ({ ...it, asOf }) as StackItem))
  }

  const reconcile = async (people: Who[], within?: string) => {
    let leftOut = 0
    // Docs knows a person by sub or by e-mail: the members of a drive come by e-mail
    const byKey = new Map<string, Who>()
    for (const who of people) {
      const key = who.owner ? who.instance : who.sub || who.email?.toLowerCase()
      if (key && !byKey.has(key)) byKey.set(key, who)
    }
    for (const group of chunk([...byKey.entries()], options.batchSize)) {
      const keys = group.filter(([, who]) => !who.owner).map(([key]) => key)
      const owners = group.filter(([, who]) => who.owner).map(([key]) => key)
      /** Null when the document asked is gone: nothing to do under it, the pointers left go with the sync of the person or the night */
      const read = async () => {
        try {
          return await docs.entryPoints(keys, within, owners)
        } catch (err) {
          if (within && err instanceof DocsError && err.status === 404 && err.json) {
            logger.debug({ within }, 'the document is gone: nothing to bring in step under it')
            return null
          }
          throw err
        }
      }

      // Finding the instance of a person can be slow: it is done once for the group
      const instances = new Map<string, string | null>()
      const instanceOf = async (key: string, who: Who, known: string | null): Promise<string | null> => {
        if (instances.has(key)) return instances.get(key)!
        let instance: string | null
        if (known && who.instance && sameHost(known, who.instance)) instance = known
        else if (known && who.instance) {
          // The instance Docs knows for her is not the one the event names (an invitation taken over): she is skipped
          logger.warn({ person: key }, 'the instance of an event is not the one Docs knows: no pointers')
          instance = null
        } else instance = known || who.instance || (who.email ? await directory.locate(who.email) : null)
        // The stack takes an instance by its host: a scheme, a path or a blank would name another one, or none
        if (instance) {
          const host = asHost(instance)
          if (!host) logger.warn({ person: key }, 'an instance that is no host: no pointers')
          instance = host
        } else if (!(known && who.instance)) logger.warn({ person: key }, 'no instance for a person: no pointers')
        instances.set(key, instance)
        return instance
      }

      const compute = async (results: Record<string, EntryPoints>) => {
        const items: Command[] = []
        for (const [key, who] of group) {
          // An e-mail or a sub like "constructor" would read a property of every object
          if (!Object.hasOwn(results, key)) continue
          const result = results[key]!
          const instance = await instanceOf(key, who, result.workplace_fqdn ?? null)
          if (!instance) continue

          // A member of a shared drive holding the document sees it there, without a pointer of their own (S2);
          // the owner's pointer of a document in the trash of Docs stays in the trash of Drive (T2)
          const wanted: WantedPointer[] = []
          for (const ep of result.entry_points) {
            if (ep.in_drive || (ep.deleted && ep.role !== 'owner')) {
              if (within) items.push({ op: 'remove', instance, externalId: ep.id })
              continue
            }
            const name = pointerName(ep.title, options.suffix)
            wanted.push(ep.deleted ? { externalId: ep.id, name, role: ep.role, onlyIfExists: true, trashed: true } : { externalId: ep.id, name, role: ep.role, trashed: false })
          }
          if (within) {
            for (const w of wanted) items.push({ op: 'ensure', instance, ...w })
            for (const id of result.others) items.push({ op: 'remove', instance, externalId: id })
          } else {
            items.push({ op: 'sync', instance, scope: 'personal', wanted })
          }
        }
        return items
      }

      const first = await read()
      if (!first) return leftOut
      let items = await compute(first)
      // A removal published after the slow part must not be overtaken by an older ensure: the entry points are
      // read again right before publishing, and every command carries the time just before that last read
      const asOf = new Date().toISOString()
      const fresh = await read()
      if (!fresh) return leftOut
      if (JSON.stringify(fresh) !== JSON.stringify(first)) items = await compute(fresh)
      const sendable = items.filter((it) => {
        if (it.op !== 'sync' || it.wanted.length <= MAX_SYNC_WANTED) return true
        leftOut++
        logger.error({ instance: it.instance, wanted: it.wanted.length, max: MAX_SYNC_WANTED }, 'list too long for the stack: sync not sent')
        return false
      })
      await send(sendable, asOf)
    }
    return leftOut
  }

  return { reconcile, send }
}
