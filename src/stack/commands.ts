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

/** The most `wanted` entries the stack takes in one sync: it applies nothing of a longer one */
export const MAX_SYNC_WANTED = 10_000

/** The move back to another instance, right after the remove of the same document: the stack takes the remove only with its move back. */
type Op = { op: string; externalId?: string; dirId?: string; fileId?: string }
export const pairedWithRemove = (item: Op, previous: Op | undefined) =>
  item.op === 'ensure' && !!item.dirId && !item.fileId && previous?.op === 'remove' && previous.externalId === item.externalId

/** Batches of at most `size` items, and at most MAX_WANTED wanted entries (a lone item, or a remove and its move back, go through whole). */
export const batches = (items: StackItem[], size: number): StackItem[][] => {
  const result: StackItem[][] = []
  let current: StackItem[] = []
  let wanted = 0
  for (const item of items) {
    const count = item.op === 'sync' ? item.wanted.length : 0
    if (current.length > 0 && !pairedWithRemove(item, current.at(-1)) && (current.length >= size || wanted + count > MAX_WANTED)) {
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
  /** instance -> fileId -> pointer: an instance holds several files for one document, a copy not taken in yet included */
  files = new Map<string, Map<string, StackPointer & { asOf: string }>>()
  drives = new Map<string, SharedDrive & { owner: string }>()
  mime = 'application/vnd.twake.docs'
  sent: StackItem[] = []
  described: { owner: string; sharingId: string }[] = []
  /** The files made for the service, with the proof their event tells */
  created: { instance: string; fileId: string; proof?: string }[] = []
  batches = 0
  private next = 1

  private all(instance: string) {
    return [...(this.files.get(instance)?.values() ?? [])]
  }

  /** The file of a command: by fileId, else the pointer of the document, which is never a copy not taken in yet. */
  private find(instance: string, fileId: string | undefined, externalId: string, scope?: 'personal' | 'drive') {
    if (fileId) return this.files.get(instance)?.get(fileId) ?? null
    return (
      this.all(instance).find(
        (p) => p.externalId === externalId && !p.copyOf && (!scope || this.ownsDriveOf(instance, p) === (scope === 'drive'))
      ) ?? null
    )
  }

  pointerOf(instance: string, externalId: string) {
    return this.find(instance, undefined, externalId)
  }

  /** Names of the untrashed files of an instance, sorted. */
  names(instance: string) {
    return this.all(instance).filter((p) => !p.trashed).map((p) => p.name).sort()
  }

  put(instance: string, pointer: Partial<StackPointer> & { externalId: string; name: string }) {
    const map = this.files.get(instance) ?? new Map()
    this.files.set(instance, map)
    const file = {
      mime: this.mime,
      dirId: 'docs-folder',
      trashed: false,
      asOf: '',
      ...pointer,
      fileId: pointer.fileId ?? `f${this.next++}`
    }
    map.set(file.fileId, file)
    return file
  }

  /** A file copied in Drive: it keeps the externalId of its source and is marked until an ensure by its fileId takes it in. */
  copyFile(instance: string, sourceFileId: string, name: string) {
    const source = this.files.get(instance)!.get(sourceFileId)!
    return this.put(instance, { ...source, fileId: undefined, name, copyOf: sourceFileId })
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
      if (it.op !== 'sync' && !!it.refusedDirId !== (it.op === 'ensure' && !!it.fileId && !!it.dirId))
        throw new Error('refusedDirId goes on an ensure with a fileId and a dirId, and on no other')
      if (it.op === 'sync') this.applySync(it)
      else if (!this.missesFile(it)) this.apply(it)
    }
  }

  private ownsDriveOf(instance: string, pointer: StackPointer) {
    return !!pointer.driveId && this.drives.get(pointer.driveId)?.owner === instance
  }

  /** As the stack: an ensure by fileId never makes a file, and a file in the trash takes it only while it is a copy waiting for its document. */
  private missesFile(it: PointerItem) {
    if (it.op !== 'ensure' || !it.fileId) return false
    const file = this.files.get(it.instance)?.get(it.fileId)
    return !file || (file.trashed && !file.copyOf)
  }

  private applySync(it: SyncItem) {
    // A copy not taken in yet is the service's to handle: it is no second pointer of its source
    const scope = this.all(it.instance).filter((p) => p.mime === this.mime && !p.copyOf && !this.ownsDriveOf(it.instance, p))
    const remove = (p: StackPointer) => this.apply({ op: 'remove', instance: it.instance, externalId: p.externalId, fileId: p.fileId, asOf: it.asOf })
    const wanted = new Set(it.wanted.map((w) => w.externalId))
    for (const w of it.wanted) {
      const [kept, ...extra] = scope.filter((p) => p.externalId === w.externalId)
      extra.forEach(remove)
      if (!kept && w.onlyIfExists) continue
      const unchanged =
        kept &&
        (kept.trashed || kept.name === w.name) &&
        (kept.role ?? undefined) === w.role &&
        (w.trashed === undefined || w.trashed === kept.trashed)
      if (unchanged) continue
      this.apply({ op: 'ensure', instance: it.instance, externalId: w.externalId, fileId: kept?.fileId, name: w.name, role: w.role, onlyIfExists: w.onlyIfExists, trashed: w.trashed, asOf: it.asOf })
    }
    scope.filter((p) => !wanted.has(p.externalId)).forEach(remove)
  }

  private apply(it: PointerItem) {
    if (it.op === 'ensure' && it.member && it.dirId) {
      const ok = [...this.drives.values()].some(
        (d) => d.owner === it.instance && d.rootIds.includes(it.dirId!) && d.members.some((m) => m.instance === it.member && !m.readOnly && m.status === 'ready')
      )
      if (!ok) {
        if (it.fallback) this.apply({ ...it, instance: it.fallback.instance, dirId: undefined, member: undefined, fallback: undefined, proof: undefined })
        return
      }
    }
    const current = this.find(it.instance, it.fileId, it.externalId, it.scope === 'drive' || it.member ? 'drive' : 'personal')
    if (current && current.asOf && it.asOf < current.asOf) return
    switch (it.op) {
      case 'ensure':
        if (!current) {
          if (it.onlyIfExists) return
          const created = this.put(it.instance, { externalId: it.externalId, name: it.name!, role: it.role, dirId: it.dirId ?? 'docs-folder', asOf: it.asOf })
          const drive = [...this.drives.values()].find((d) => d.owner === it.instance && d.rootIds.includes(created.dirId))
          if (drive) created.driveId = drive.id
          this.created.push({ instance: it.instance, fileId: created.fileId, proof: it.dirId ? it.proof : undefined })
          return
        }
        delete current.copyOf
        current.externalId = it.externalId
        if (it.trashed !== undefined) current.trashed = it.trashed
        current.name = it.name ?? current.name
        current.role = it.role
        if (it.dirId && !current.trashed) current.dirId = it.dirId
        current.asOf = it.asOf
        return
      case 'remove':
        if (current) this.files.get(it.instance)?.delete(current.fileId)
        return
      case 'trash':
      case 'restore':
        if (!current) return
        current.trashed = it.op === 'trash'
        current.asOf = it.asOf
    }
  }
}
