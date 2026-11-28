import type { PointerItem, SharedDrive, Stack, StackItem, StackPointer, SyncItem } from './port.ts'

export const EXCHANGE = 'drive'
export const BATCH = 'drive.pointer.batch'
export const DESCRIBE = 'drive.sharing.describe'

export interface Publisher {
  publish(exchange: string, routingKey: string, message: Record<string, unknown>): Promise<void>
}

export const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

/** The most `wanted` entries of the sync items one message carries */
export const MAX_WANTED = 5000

/** Batches of at most `size` items, and at most MAX_WANTED wanted entries (a lone item goes through whole). */
export const batches = (items: StackItem[], size: number): StackItem[][] => {
  const result: StackItem[][] = []
  let current: StackItem[] = []
  let wanted = 0
  for (const item of items) {
    const count = item.op === 'sync' ? item.wanted.length : 0
    if (current.length > 0 && (current.length >= size || wanted + count > MAX_WANTED)) {
      result.push(current)
      current = []
      wanted = 0
    }
    current.push(item)
    wanted += count
  }
  if (current.length > 0) result.push(current)
  return result
}

/**
 * The stack: commands published on RabbitMQ (with publisher confirms, before
 * the event is acknowledged: a crash in between sends them again, which
 * changes nothing). Nothing is read from it: its answers are events.
 */
export const createStack = (options: {
  publisher: Publisher
  app: string
  mime: string
  folder: string
  batchSize: number
}): Stack => ({
  async send(items) {
    for (const batch of batches(items, options.batchSize)) {
      await options.publisher.publish(EXCHANGE, BATCH, {
        app: options.app,
        mime: options.mime,
        folder: options.folder,
        items: batch
      })
    }
  },
  describe: (owner, sharingId) => options.publisher.publish(EXCHANGE, DESCRIBE, { instance: owner, sharing_id: sharingId })
})

/** The stack in memory: it applies the commands as the real one does. */
export class FakeStack implements Stack {
  /** instance -> externalId -> pointer */
  files = new Map<string, Map<string, StackPointer & { asOf: string }>>()
  drives = new Map<string, SharedDrive & { owner: string }>()
  mime = 'application/vnd.twake.docs'
  sent: StackItem[] = []
  described: { owner: string; sharingId: string }[] = []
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
      mime: this.mime,
      dirId: 'docs-folder',
      trashed: false,
      asOf: '',
      ...pointer
    })
  }

  addDrive(owner: string, drive: SharedDrive) {
    this.drives.set(drive.id, { ...drive, owner })
  }

  /** The sharing.drive.state event the stack publishes for a drive its owner holds, or null. */
  driveState(owner: string, sharingId: string, at = new Date().toISOString()) {
    const d = this.drives.get(sharingId)
    if (!d || d.owner !== owner) return null
    return {
      sharing_id: d.id,
      instance: owner,
      name: d.name,
      file_ids: d.rootIds,
      members: d.members.map((m) => ({ member: `https://${m.instance}`, email: m.email, read_only: m.readOnly, status: m.status })),
      at
    }
  }

  async describe(owner: string, sharingId: string) {
    this.described.push({ owner, sharingId })
  }

  async send(items: StackItem[]) {
    this.batches++
    for (const it of items) {
      this.sent.push(it)
      if (it.op === 'sync') this.applySync(it)
      else this.apply(it)
    }
  }

  private ownsDriveOf(instance: string, pointer: StackPointer) {
    return !!pointer.driveId && this.drives.get(pointer.driveId)?.owner === instance
  }

  private applySync(it: SyncItem) {
    const scope = [...(this.files.get(it.instance)?.values() ?? [])].filter((p) => p.mime === this.mime && !this.ownsDriveOf(it.instance, p))
    const wanted = new Set(it.wanted.map((w) => w.externalId))
    for (const w of it.wanted) {
      const current = this.pointerOf(it.instance, w.externalId)
      if (current && !scope.includes(current)) continue
      if (!current && w.onlyIfExists) continue
      const unchanged =
        current &&
        (current.trashed || current.name === w.name) &&
        (current.role ?? undefined) === w.role &&
        (w.trashed === undefined || w.trashed === current.trashed)
      if (unchanged) continue
      this.apply({ op: 'ensure', instance: it.instance, externalId: w.externalId, name: w.name, role: w.role, onlyIfExists: w.onlyIfExists, trashed: w.trashed, asOf: it.asOf })
    }
    for (const p of scope) {
      if (!wanted.has(p.externalId)) this.apply({ op: 'remove', instance: it.instance, externalId: p.externalId, asOf: it.asOf })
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
        if (it.trashed !== undefined) current.trashed = it.trashed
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
}
