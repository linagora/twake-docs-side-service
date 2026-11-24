import type { AccessSummary, Docs, DocSummary, ManagedAccess, Role } from './port.ts'
import { DocsError } from './port.ts'

interface FakeDoc {
  id: string
  title: string
  parentId: string | null
  deleted: boolean
  accesses: Map<string, Role>
}

const RANK: Record<Role, number> = { reader: 1, commenter: 2, editor: 3, administrator: 4, owner: 5 }

/** Docs in memory: the tree, the accesses, the users. Enough for the logic. */
export class FakeDocs implements Docs {
  docs = new Map<string, FakeDoc>()
  users = new Map<string, { email: string; language?: string; timezone?: string }>()
  calls: string[] = []
  managed = new Map<string, ManagedAccess[]>()
  grants = new Map<string, { docId: string; sourceId: string; role: Role; memberCount?: number }>()

  addUser(sub: string, email: string) {
    this.users.set(sub, { email })
  }

  addDoc(id: string, title: string, options: { parent?: string; accesses?: Record<string, Role> } = {}) {
    this.docs.set(id, {
      id,
      title,
      parentId: options.parent ?? null,
      deleted: false,
      accesses: new Map(Object.entries(options.accesses ?? {}))
    })
  }

  private roleOf(doc: FakeDoc, sub: string): Role | null {
    let best: Role | null = null
    for (let d: FakeDoc | undefined = doc; d; d = d.parentId ? this.docs.get(d.parentId) : undefined) {
      const r = d.accesses.get(sub)
      if (r && (!best || RANK[r] > RANK[best])) best = r
    }
    return best
  }

  private depth(doc: FakeDoc): number {
    let n = 1
    for (let d = doc; d.parentId; d = this.docs.get(d.parentId)!) n++
    return n
  }

  private isDeleted(doc: FakeDoc): boolean {
    for (let d: FakeDoc | undefined = doc; d; d = d.parentId ? this.docs.get(d.parentId) : undefined) {
      if (d.deleted) return true
    }
    return false
  }

  private summary(doc: FakeDoc, sub: string): DocSummary {
    return {
      id: doc.id,
      title: doc.title,
      userRole: this.roleOf(doc, sub),
      depth: this.depth(doc),
      deleted: this.isDeleted(doc)
    }
  }

  private requireUser(sub: string) {
    if (!this.users.has(sub)) throw new DocsError(403, 'Unknown user.')
  }

  async listEntryPoints(sub: string) {
    this.calls.push(`list:${sub}`)
    this.requireUser(sub)
    const result: DocSummary[] = []
    for (const doc of this.docs.values()) {
      if (this.isDeleted(doc) || !this.roleOf(doc, sub)) continue
      const parent = doc.parentId ? this.docs.get(doc.parentId) : undefined
      if (parent && this.roleOf(parent, sub)) continue
      result.push(this.summary(doc, sub))
    }
    return result
  }

  async listAccesses(sub: string, id: string) {
    this.requireUser(sub)
    const doc = this.docs.get(id)
    if (!doc) throw new DocsError(404, 'not found')
    const result: AccessSummary[] = []
    for (let d: FakeDoc | undefined = doc; d; d = d.parentId ? this.docs.get(d.parentId) : undefined) {
      for (const [who, role] of d.accesses) {
        // As the API of Docs: people are named by e-mail, never by sub
        result.push({ sub: null, email: this.users.get(who)?.email ?? null, role, documentId: d.id })
      }
    }
    return result
  }

  async getDocument(sub: string, id: string) {
    this.requireUser(sub)
    const doc = this.docs.get(id)
    if (!doc) throw new DocsError(404, 'not found')
    if (!this.roleOf(doc, sub)) throw new DocsError(403, 'forbidden')
    return this.summary(doc, sub)
  }

  async updateTitle(sub: string, id: string, title: string) {
    this.calls.push(`title:${sub}:${id}:${title}`)
    const doc = await this.getDocument(sub, id)
    if (!doc.userRole || RANK[doc.userRole] < RANK.editor) throw new DocsError(403, 'forbidden')
    this.docs.get(id)!.title = title
  }

  async trash(sub: string, id: string) {
    this.calls.push(`trash:${sub}:${id}`)
    const doc = await this.getDocument(sub, id)
    if (doc.userRole !== 'owner' && doc.userRole !== 'administrator') throw new DocsError(403, 'forbidden')
    this.docs.get(id)!.deleted = true
  }

  async restore(sub: string, id: string) {
    this.calls.push(`restore:${sub}:${id}`)
    this.requireUser(sub)
    const doc = this.docs.get(id)
    if (!doc) throw new DocsError(404, 'not found')
    doc.deleted = false
  }

  async duplicate(sub: string, id: string) {
    this.calls.push(`duplicate:${sub}:${id}`)
    const doc = await this.getDocument(sub, id)
    const copy = `${id}-copy`
    this.addDoc(copy, `${doc.title} (copie)`, { accesses: { [sub]: 'owner' } })
    return { id: copy }
  }

  async ensureUser(user: { sub: string; email: string }) {
    this.calls.push(`ensureUser:${user.sub}`)
    const created = !this.users.has(user.sub)
    if (created) this.users.set(user.sub, { email: user.email })
    return { id: user.sub, created }
  }

  async putUserSettings(settings: { email: string; language?: string | null; timezone?: string | null }) {
    this.calls.push(`settings:${settings.email}:${settings.language ?? ''}:${settings.timezone ?? ''}`)
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === settings.email.toLowerCase()) {
        if (settings.language) user.language = settings.language
        if (settings.timezone) user.timezone = settings.timezone
        return { applied: true }
      }
    }
    return { applied: false }
  }

  async putManagedAccesses(docId: string, accesses: ManagedAccess[]) {
    this.calls.push(`managed:${docId}:${accesses.map((a) => `${a.email}=${a.role}`).join(',')}`)
    this.managed.set(docId, accesses)
    return { created: accesses.map((a) => a.email), updated: [], removed: [], invited: [], unknown: [] }
  }

  async ensureSharedDriveGrant(docId: string, grant: { sourceId: string; name: string; role: Role; memberCount?: number }) {
    const id = `grant-${docId}-${grant.sourceId}`
    this.grants.set(id, { docId, sourceId: grant.sourceId, role: grant.role, memberCount: grant.memberCount })
    this.calls.push(`grant:${docId}:${grant.sourceId}:${grant.role}`)
    return { id }
  }

  async deleteGrant(_docId: string, grantId: string) {
    this.grants.delete(grantId)
    this.calls.push(`ungrant:${grantId}`)
  }

  async patchGrant(grantId: string, patch: { memberCount: number }) {
    const g = this.grants.get(grantId)
    if (g) g.memberCount = patch.memberCount
  }
}
