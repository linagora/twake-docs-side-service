import type { PointerItem, SharedDrive, Stack, StackPointer } from './port.ts'
import { StackError } from './port.ts'

export const EXCHANGE = 'drive'
export const BATCH = 'drive.pointer.batch'

export interface Publisher {
  publish(exchange: string, routingKey: string, message: Record<string, unknown>): Promise<void>
}

export const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

/**
 * The stack: commands published on RabbitMQ (with publisher confirms, before
 * the event is acknowledged: a crash in between sends them again, which
 * changes nothing), reads through its admin API.
 */
export const createStack = (options: {
  publisher: Publisher
  adminUrl: string
  adminUser: string
  adminPassword: string
  app: string
  mime: string
  folder: string
  batchSize: number
  fetch?: typeof fetch
  timeoutMs?: number
}): Stack => {
  const base = options.adminUrl.replace(/\/$/, '')
  const doFetch = options.fetch ?? fetch
  const auth = `Basic ${Buffer.from(`${options.adminUser}:${options.adminPassword}`).toString('base64')}`

  const call = async <T>(method: string, path: string, body?: unknown): Promise<T | null> => {
    const response = await doFetch(`${base}${path}`, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)
    })
    if (response.status === 404) return null
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new StackError(response.status, `${method} ${path}: ${response.status} ${text}`)
    }
    return (await response.json()) as T
  }

  return {
    async send(items) {
      for (const batch of chunk(items, options.batchSize)) {
        await options.publisher.publish(EXCHANGE, BATCH, {
          app: options.app,
          mime: options.mime,
          folder: options.folder,
          items: batch
        })
      }
    },
    async pointers(instances) {
      const result = new Map<string, StackPointer[] | null>()
      for (const batch of chunk([...new Set(instances)], options.batchSize)) {
        const res = await call<{ instances: Record<string, StackPointer[] | { error: string }> }>(
          'POST',
          '/instances/pointers/query',
          { instances: batch }
        )
        for (const [instance, value] of Object.entries(res?.instances ?? {})) {
          result.set(instance, Array.isArray(value) ? value : null)
        }
      }
      return result
    },
    // The stack reads the domain of the path as it is: its port stays `:4660`, not `%3A4660`
    drive: (owner, sharingId) => call<SharedDrive>('GET', `/instances/${owner}/sharings/${encodeURIComponent(sharingId)}/drive`)
  }
}

/** The stack in memory: it applies the commands as the real one does. */
export class FakeStack implements Stack {
  /** instance -> externalId -> pointer */
  files = new Map<string, Map<string, StackPointer & { asOf: string }>>()
  drives = new Map<string, SharedDrive & { owner: string }>()
  sent: PointerItem[] = []
  batches = 0
  private next = 1

  pointerOf(instance: string, externalId: string) {
    return this.files.get(instance)?.get(externalId) ?? null
  }

  /** Names of the untrashed pointers of an instance, sorted. */
  names(instance: string) {
    return [...(this.files.get(instance)?.values() ?? [])].filter((p) => !p.trashed).map((p) => p.name).sort()
  }

  put(instance: string, pointer: Partial<StackPointer> & { externalId: string; name: string }) {
    const map = this.files.get(instance) ?? new Map()
    this.files.set(instance, map)
    map.set(pointer.externalId, {
      fileId: `f${this.next++}`,
      mime: 'application/vnd.twake.docs',
      dirId: 'docs-folder',
      trashed: false,
      asOf: '',
      ...pointer
    })
  }

  addDrive(owner: string, drive: SharedDrive) {
    this.drives.set(drive.id, { ...drive, owner })
  }

  async send(items: PointerItem[]) {
    this.batches++
    for (const it of items) {
      this.sent.push(it)
      this.apply(it)
    }
  }

  private apply(it: PointerItem) {
    if (it.op === 'ensure' && it.member && it.dirId) {
      const ok = [...this.drives.values()].some(
        (d) => d.owner === it.instance && d.rootIds.includes(it.dirId!) && d.members.some((m) => m.instance === it.member && !m.readOnly && m.status === 'ready')
      )
      if (!ok) {
        if (it.fallback) this.apply({ ...it, instance: it.fallback.instance, dirId: undefined, member: undefined, fallback: undefined })
        return
      }
    }
    const current = this.pointerOf(it.instance, it.externalId)
    if (current && current.asOf && it.asOf < current.asOf) return
    switch (it.op) {
      case 'ensure':
        if (!current) {
          if (it.onlyIfExists) return
          this.put(it.instance, { externalId: it.externalId, name: it.name!, role: it.role, dirId: it.dirId ?? 'docs-folder', asOf: it.asOf })
          if (it.dirId) {
            const drive = [...this.drives.values()].find((d) => d.owner === it.instance && d.rootIds.includes(it.dirId!))
            if (drive) this.pointerOf(it.instance, it.externalId)!.driveId = drive.id
          }
          return
        }
        current.name = it.name ?? current.name
        current.role = it.role
        if (it.dirId && !current.trashed) current.dirId = it.dirId
        current.asOf = it.asOf
        return
      case 'remove':
        this.files.get(it.instance)?.delete(it.externalId)
        return
      case 'trash':
      case 'restore':
        if (!current) return
        current.trashed = it.op === 'trash'
        current.asOf = it.asOf
    }
  }

  async pointers(instances: string[]) {
    const result = new Map<string, StackPointer[] | null>()
    for (const instance of instances) result.set(instance, [...(this.files.get(instance)?.values() ?? [])].map((p) => ({ ...p })))
    return result
  }

  async drive(owner: string, sharingId: string) {
    const d = this.drives.get(sharingId)
    if (!d || d.owner !== owner) return null
    return { id: d.id, name: d.name, rootIds: d.rootIds, members: d.members }
  }
}
