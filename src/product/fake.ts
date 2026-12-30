import type { Docs, DriveGrant, DocumentInfo, EntryPoints, Gesture, GestureResult, Grant, Member, MembersReport, OnBehalf, Person, Role } from './port.ts'
import { DocsError } from './port.ts'

interface FakeAccess {
  role: Role
  managed: boolean
}

interface FakeDoc {
  id: string
  title: string
  parentId: string | null
  deleted: boolean
  accesses: Map<string, FakeAccess>
  /** Open to its link: read with no role */
  link: boolean
}

interface FakeMember extends Member {
  at: string
  removed: boolean
}

interface FakeGrant extends Grant {
  members: Map<string, FakeMember>
  membersAsOf: string | null
}

const RANK: Record<Role, number> = { reader: 1, commenter: 2, editor: 3, administrator: 4, owner: 5 }

/**
 * Docs in memory, as the twake app answers: the tree, the accesses, the
 * grants and their members, the strongest role of a person among the grants.
 */
export class FakeDocs implements Docs {
  docs = new Map<string, FakeDoc>()
  people = new Map<string, { email: string; workplace_fqdn: string | null; language?: string; settingsAt?: string }>()
  grantsById = new Map<string, FakeGrant>()
  gestures = new Map<string, Partial<Record<'trash' | 'title' | 'move', string>>>()
  proofs = new Map<string, { proof: string; creator: string }>()
  copies = new Map<string, string>()
  copySources = new Map<string, string>()
  calls: string[] = []
  private next = 1

  addUser(sub: string, email: string, workplaceFqdn: string | null = `${sub}.example.net`) {
    this.people.set(sub, { email, workplace_fqdn: workplaceFqdn })
  }

  addDoc(id: string, title: string, options: { parent?: string; accesses?: Record<string, Role>; link?: boolean } = {}) {
    const accesses = new Map<string, FakeAccess>()
    for (const [sub, role] of Object.entries(options.accesses ?? {})) accesses.set(sub, { role, managed: false })
    this.docs.set(id, { id, title, parentId: options.parent ?? null, deleted: false, accesses, link: options.link ?? false })
  }

  addGrant(docId: string, grant: Partial<Grant> & { source_kind: string; source_id: string; role: Role }): string {
    const id = `g${this.next++}`
    this.grantsById.set(id, {
      id,
      document_id: docId,
      organization_id: null,
      external_id: null,
      owner_instance: null,
      ...grant,
      members: new Map(),
      membersAsOf: null
    })
    return id
  }

  roleOf(docId: string, sub: string): Role | null {
    let best: Role | null = null
    for (let d = this.docs.get(docId); d; d = d.parentId ? this.docs.get(d.parentId) : undefined) {
      const r = d.accesses.get(sub)?.role
      if (r && (!best || RANK[r] > RANK[best])) best = r
    }
    return best
  }

  private chain(docId: string): FakeDoc[] {
    const docs: FakeDoc[] = []
    for (let d = this.docs.get(docId); d; d = d.parentId ? this.docs.get(d.parentId) : undefined) docs.push(d)
    return docs
  }

  private isDeleted(docId: string) {
    return this.chain(docId).some((d) => d.deleted)
  }

  private rootOf(docId: string) {
    return this.chain(docId).at(-1)!.id
  }

  private tree(rootId: string): string[] {
    const ids = [rootId]
    for (let i = 0; i < ids.length; i++) for (const d of this.docs.values()) if (d.parentId === ids[i]) ids.push(d.id)
    return ids
  }

  private person(sub: string): Person {
    const u = this.people.get(sub)
    return { sub, email: u?.email ?? null, workplace_fqdn: u?.workplace_fqdn ?? null }
  }

  private subOf(key: string): string | null {
    if (this.people.has(key)) return key
    for (const [sub, u] of this.people) if (u.email.toLowerCase() === key.toLowerCase()) return sub
    return null
  }

  /** A member, not removed, of a shared drive grant of the document, by e-mail or instance */
  private inDrive(docId: string, sub: string) {
    const person = this.people.get(sub)
    if (!person) return false
    return [...this.grantsById.values()].some(
      (g) =>
        g.document_id === docId &&
        g.source_kind === 'shared_drive' &&
        [...g.members.values()].some(
          (m) => !m.removed && (m.email.toLowerCase() === person.email.toLowerCase() || (!!m.workplace_fqdn && m.workplace_fqdn === person.workplace_fqdn))
        )
    )
  }

  async entryPoints(people: string[], within?: string, instances: string[] = []) {
    this.calls.push(`entryPoints:${[...people, ...instances].join(',')}${within ? `@${within}` : ''}`)
    if (people.length + instances.length === 0 || people.length + instances.length > 200) throw new DocsError(400, 'people or instances: 1 to 200', undefined, true)
    if (within && !this.docs.has(within)) throw new DocsError(404, 'No Document matches the given query.', undefined, true)
    const results: Record<string, EntryPoints> = {}
    // As the twake app answers: the document asked and the pages under it, not its whole tree
    const tree = within && this.docs.has(within) ? new Set(this.tree(within)) : null
    // As Docs: an instance names its one account, an instance unknown or with several is left out
    const named = [...people.map((key) => [key, this.subOf(key)] as const), ...instances.map((key) => [key, this.ownerOf(key)] as const)]
    for (const [key, sub] of named) {
      if (!sub || sub === 'none' || sub === 'refused') continue
      const entries = []
      for (const doc of this.docs.values()) {
        const role = this.roleOf(doc.id, sub)
        if (!role || (doc.parentId && this.roleOf(doc.parentId, sub))) continue
        const deleted = this.isDeleted(doc.id)
        if (deleted && role !== 'owner') continue
        if (tree && !tree.has(doc.id)) continue
        entries.push({ id: doc.id, title: doc.title, role, deleted, in_drive: this.inDrive(doc.id, sub) })
      }
      const ids = new Set(entries.map((e) => e.id))
      results[key] = {
        workplace_fqdn: this.people.get(sub)?.workplace_fqdn ?? null,
        entry_points: entries,
        others: tree ? [...tree].filter((id) => !ids.has(id)) : []
      }
    }
    return results
  }

  async document(id: string): Promise<DocumentInfo> {
    const doc = this.docs.get(id)
    if (!doc) throw new DocsError(404, 'not found', undefined, true)
    const accessors = new Map<string, Person & { managed?: boolean }>()
    for (const d of this.chain(id)) for (const [sub, a] of d.accesses) accessors.set(sub, { ...this.person(sub), managed: a.managed })
    const owners = [...accessors.keys()].filter((sub) => this.roleOf(id, sub) === 'owner').map((sub) => this.person(sub))
    const treeAccessors = new Map<string, Person>()
    for (const tid of this.tree(id)) for (const sub of this.docs.get(tid)!.accesses.keys()) treeAccessors.set(sub, this.person(sub))
    // As the twake app answers: the owners apart, never in the lists of people
    const notOwner = (p: Person) => !owners.some((o) => o.sub === p.sub)
    return {
      id,
      title: doc.title,
      parent_id: doc.parentId,
      root_id: this.rootOf(id),
      deleted: this.isDeleted(id),
      owners,
      accessors: [...accessors.values()].filter(notOwner),
      tree_accessors: [...treeAccessors.values()].filter(notOwner),
      grants: [...this.grantsById.values()].filter((g) => g.document_id === id).map((g) => this.grantOf(g))
    }
  }

  private grantOf(g: FakeGrant): Grant {
    const { members: _m, membersAsOf: _a, ...grant } = g
    return grant
  }

  async grants(source?: { kind: string; id: string }) {
    return [...this.grantsById.values()]
      .filter((g) => !source || (g.source_kind === source.kind && g.source_id === source.id))
      .map((g) => this.grantOf(g))
  }

  async users() {
    return [...this.people.keys()].map((sub) => this.person(sub))
  }

  /** The managed accesses of a document from its grants: the strongest role, a direct access wins, owners left out. */
  private recompute(docId: string): MembersReport {
    const doc = this.docs.get(docId)!
    const wanted = new Map<string, Role>()
    let count = 0
    for (const g of this.grantsById.values()) {
      if (g.document_id !== docId) continue
      for (const m of g.members.values()) {
        if (m.removed) continue
        count++
        const sub = this.subOf(m.email)
        if (!sub) continue
        const role: Role = m.read_only ? 'reader' : g.role === 'owner' ? 'administrator' : g.role
        const current = wanted.get(sub)
        if (!current || RANK[role] > RANK[current]) wanted.set(sub, role)
      }
    }
    const report: MembersReport = { document_id: docId, member_count: count, changed: [], removed: [] }
    for (const [sub, a] of [...doc.accesses]) {
      if (a.managed && !wanted.has(sub)) {
        doc.accesses.delete(sub)
        report.removed.push(this.person(sub))
      }
    }
    for (const [sub, role] of wanted) {
      const a = doc.accesses.get(sub)
      if (a && !a.managed) continue
      if (this.roleOf(docId, sub) === 'owner' && !a) continue
      if (!a || a.role !== role) {
        doc.accesses.set(sub, { role, managed: true })
        report.changed.push({ ...this.person(sub), role })
      }
    }
    return report
  }

  async putGrantMembers(grantId: string, members: Member[], asOf: string) {
    this.calls.push(`putMembers:${grantId}:${members.map((m) => m.email).join(',')}`)
    const g = this.grantsById.get(grantId)
    if (!g) throw new DocsError(404, 'not found')
    if (g.membersAsOf && asOf < g.membersAsOf) throw new DocsError(409, 'older than the last members')
    g.membersAsOf = asOf
    const listed = new Set(members.map((m) => m.email.toLowerCase()))
    for (const [email, m] of g.members) if (!listed.has(email) && m.at < asOf) m.removed = true
    for (const m of members) {
      const existing = g.members.get(m.email.toLowerCase())
      if (existing && existing.at > asOf) continue
      g.members.set(m.email.toLowerCase(), { ...m, email: m.email.toLowerCase(), at: asOf, removed: false })
    }
    return this.recompute(g.document_id)
  }

  async putSourceMembers(source: { kind: string; id: string }, members: Member[], asOf: string, owner?: Member) {
    this.calls.push(`putSourceMembers:${source.id}:${members.map((m) => m.email).join(',')}`)
    const reports: MembersReport[] = []
    for (const g of this.grantsById.values()) {
      if (g.source_kind !== source.kind || g.source_id !== source.id) continue
      if (g.membersAsOf && asOf < g.membersAsOf) continue
      const kept = [...g.members.values()].filter((m) => !m.removed)
      const same =
        kept.length === new Set(members.map((m) => m.email.toLowerCase())).size &&
        members.every((m) => {
          const row = g.members.get(m.email.toLowerCase())
          return (
            row && !row.removed && !!row.read_only === !!m.read_only && (!m.sub || row.sub === m.sub) &&
            (!m.workplace_fqdn || row.workplace_fqdn?.toLowerCase() === m.workplace_fqdn.toLowerCase())
          )
        })
      if (g.membersAsOf && same) {
        g.membersAsOf = asOf
        continue
      }
      // As the product: the list that takes the owner off makes what the grant gave her her own
      const row = owner && g.members.get(owner.email)
      const sub = row && !row.removed ? this.subOf(owner!.email) : null
      const access = sub ? this.docs.get(g.document_id)!.accesses.get(sub) : undefined
      if (access) access.managed = false
      reports.push(await this.putGrantMembers(g.id, members, asOf))
    }
    return reports
  }

  async recomputeGrantAccesses(after: string | null, limit: number) {
    this.calls.push(`recompute:${after ?? ''}:${limit}`)
    const ids = [...new Set([...this.grantsById.values()].map((g) => g.document_id))].sort().filter((id) => !after || id > after)
    const batch = ids.slice(0, limit)
    let restored = 0
    let removed = 0
    for (const id of batch) {
      const report = this.recompute(id)
      restored += report.changed.length
      removed += report.removed.length
    }
    return { documents: batch.length, restored, removed, next: batch.length === limit ? batch.at(-1)! : null }
  }

  async postGrantMembers(source: { kind: string; id: string }, change: { add: Member[]; remove: Member[] }, at: string) {
    this.calls.push(`postMembers:${source.id}:+${change.add.map((m) => m.email).join(',')}-${change.remove.map((m) => m.email).join(',')}`)
    const reports: MembersReport[] = []
    for (const g of this.grantsById.values()) {
      if (g.source_kind !== source.kind || g.source_id !== source.id) continue
      for (const [list, removed] of [[change.add, false], [change.remove, true]] as const) {
        for (const m of list) {
          const key = m.email.toLowerCase()
          const existing = g.members.get(key)
          if (existing && existing.at > at) continue
          g.members.set(key, { ...existing, ...m, email: key, at, removed })
        }
      }
      reports.push(this.recompute(g.document_id))
    }
    return reports
  }

  /** As Docs at the creation of a document with a placement */
  giveProof(docId: string, creator: string) {
    const proof = `proof${this.next++}`
    this.proofs.set(docId, { proof, creator })
    return proof
  }

  async poseDriveGrant(docId: string, by: { creationProof: string } | { copyKey: string }, asOf: string, drive?: DriveGrant) {
    this.calls.push(`driveGrant:${docId}:${drive?.sourceId ?? ''}`)
    if (!this.docs.has(docId) || this.isDeleted(docId)) return false
    const moved = this.gestures.get(docId)?.move
    if (moved && asOf <= moved) return false
    if ('copyKey' in by) {
      if (this.copies.get(by.copyKey) !== docId) return false
    } else {
      const known = this.proofs.get(docId)
      if (!known || known.proof !== by.creationProof) return false
      this.proofs.delete(docId)
      if (this.docs.get(docId)!.accesses.get(known.creator)?.role !== 'owner') return false
    }
    if (drive && ![...this.grantsById.values()].some((g) => g.document_id === docId && g.source_id === drive.sourceId)) {
      this.addGrant(docId, { source_kind: 'shared_drive', source_id: drive.sourceId, owner_instance: drive.ownerInstance, name: drive.name, role: drive.role })
    }
    return true
  }

  async deleteGrant(docId: string, grantId: string) {
    this.calls.push(`ungrant:${grantId}`)
    if (!this.grantsById.delete(grantId)) throw new DocsError(404, 'not found')
    this.recompute(docId)
  }

  async ensureUser(user: { sub: string; email: string; workplaceFqdn?: string }) {
    this.calls.push(`ensureUser:${user.sub}`)
    const created = !this.people.has(user.sub)
    this.people.set(user.sub, { ...this.people.get(user.sub), email: user.email, workplace_fqdn: user.workplaceFqdn ?? null })
    return { id: user.sub, created }
  }

  async putUserSettings(settings: { email: string; language?: string | null; updatedAt?: string }) {
    this.calls.push(`settings:${settings.email}:${settings.language ?? ''}`)
    const sub = this.subOf(settings.email)
    const user = sub ? this.people.get(sub) : undefined
    if (!user || (user.settingsAt && settings.updatedAt && settings.updatedAt < user.settingsAt)) return { applied: false }
    if (settings.language) user.language = settings.language
    user.settingsAt = settings.updatedAt
    return { applied: true }
  }

  // shortcut: keeps no table of changes, so a later list naming the former e-mail is not followed; enough for the handler
  async changeEmail(change: { previousEmail: string; email: string; asOf: string }) {
    this.calls.push(`email:${change.previousEmail}>${change.email}`)
    const [from, to] = [change.previousEmail.toLowerCase(), change.email.toLowerCase()]
    if (from === to) return { changed: false, documents: [] }
    const holders = [...this.people.values()].filter((p) => [from, to].includes(p.email.toLowerCase()))
    if (holders.length > 1) throw new DocsError(409, 'Two accounts hold the e-mails of this person.', undefined, true)
    for (const p of holders) p.email = to
    const documents: MembersReport[] = []
    for (const g of this.grantsById.values()) {
      const row = g.members.get(from)
      if (!row) continue
      g.members.delete(from)
      g.members.set(to, { ...row, email: to })
      documents.push(this.recompute(g.document_id))
    }
    return { changed: true, documents }
  }

  async getDocument(person: OnBehalf, id: string) {
    // As Docs: the instance, when given, names the person, whatever the sub of the stack. The errors are those of the client
    const found = person.instance ? this.ownerOf(person.instance) : person.sub
    if (!found || found === 'none' || found === 'refused' || !this.people.has(found)) throw new DocsError(401, 'Unknown user.', 'unknown_user', true)
    const sub = found
    const doc = this.docs.get(id)
    if (!doc) throw new DocsError(404, 'no_document', 'no_document', true)
    const role = this.roleOf(id, sub)
    // As Docs: a document open to its link is read with no role
    if (!role && !doc.link) throw new DocsError(403, 'no_access', 'no_access', true)
    return { id, title: doc.title, userRole: role, deleted: this.isDeleted(id) }
  }

  async applyGesture(documentId: string, g: Gesture): Promise<GestureResult> {
    this.calls.push(`gesture:${g.field}:${documentId}`)
    const doc = this.docs.get(documentId)
    if (!doc) return 'gone'
    // The author, when given, is the person who acts: her rights count, not the sub of the owner of the instance
    if (!g.authorEmail && g.ownerInstance && this.ownerOf(g.ownerInstance) === 'none') throw new DocsError(404, 'no_user', 'no_user', true)
    const acting = g.authorEmail ? this.accountOf(g.authorEmail, g.authorInstance) : g.ownerInstance ? this.ownerOf(g.ownerInstance) : g.sub
    if (acting === 'none' || acting === 'refused') return 'forbidden'
    if (!g.authorEmail && !g.ownerInstance && g.sub && !this.people.has(g.sub)) throw new DocsError(404, 'no_user', 'no_user', true)
    const kept = g.field === 'restore' ? 'trash' : g.field
    const date = this.gestures.get(documentId)?.[kept]
    if (date && g.asOf < date) return 'stale'
    const role = acting ? this.roleOf(documentId, acting) : null
    if (g.field === 'trash' && role !== 'owner') return 'forbidden'
    if (g.field === 'restore' && !role) return 'forbidden'
    if (g.field === 'title' && (!role || RANK[role] < RANK.editor)) return 'forbidden'
    if (g.field === 'title' && !g.title?.trim()) throw new DocsError(400, '{"title":["This field may not be blank."]}', undefined, true)
    if (g.field === 'move' && acting && role !== 'owner' && role !== 'administrator') return 'forbidden'
    if (g.field === 'move' && !acting && g.arrived) {
      // As Docs without a person: only a document in the drive it leaves, or already in the one it enters, moves
      const holds = (drive?: string) => !!drive && [...this.grantsById.values()].some((x) => x.document_id === documentId && x.source_kind === 'shared_drive' && x.source_id === drive)
      if (!holds(g.left) && !holds(g.arrived.source_id)) {
        if (g.left) throw new DocsError(403, 'unproven', 'unproven', true)
        return 'forbidden'
      }
    }
    if (g.field === 'move') {
      this.proofs.delete(documentId)
      // No await from the date check to the date kept: one transaction
      for (const grant of [...this.grantsById.values()]) {
        if (grant.document_id === documentId && g.left && grant.source_kind === 'shared_drive' && grant.source_id === g.left) this.grantsById.delete(grant.id)
      }
      if (g.arrived && ![...this.grantsById.values()].some((x) => x.document_id === documentId && x.source_id === g.arrived!.source_id)) {
        this.addGrant(documentId, { source_kind: 'shared_drive', source_id: g.arrived.source_id, owner_instance: g.arrived.owner_instance, name: g.arrived.name, role: 'editor' })
      }
      // As Docs: the members the move carries are the complete list of the grant at their date, unless it has a newer one
      const entered = g.arrived && [...this.grantsById.values()].find((x) => x.document_id === documentId && x.source_id === g.arrived!.source_id)
      const asOf = g.arrived?.members_as_of
      if (entered && asOf && !(entered.membersAsOf && asOf < entered.membersAsOf)) {
        entered.membersAsOf = asOf
        const listed = new Set((g.arrived!.members ?? []).map((m) => m.email.toLowerCase()))
        for (const [email, m] of entered.members) if (!listed.has(email) && m.at < asOf) m.removed = true
        for (const m of g.arrived!.members ?? []) {
          const existing = entered.members.get(m.email.toLowerCase())
          if (existing && existing.at > asOf) continue
          entered.members.set(m.email.toLowerCase(), { ...m, email: m.email.toLowerCase(), at: asOf, removed: false })
        }
      }
      this.recompute(documentId)
    }
    if (g.field === 'trash') doc.deleted = true
    if (g.field === 'restore') doc.deleted = false
    if (g.field === 'title') doc.title = g.title ?? doc.title
    this.gestures.set(documentId, { ...this.gestures.get(documentId), [kept]: g.asOf })
    return 'applied'
  }

  /** As Docs: the one account with this e-mail on this instance; 'none' when the instance has no account (404), 'refused' for an e-mail that does not match or several accounts (403) */
  private accountOf(email: string, instance: string | undefined): string | 'none' | 'refused' {
    if (!instance) return 'refused'
    const onInstance = this.onInstance(instance)
    if (onInstance.length === 0) return 'none'
    const found = onInstance.filter(([, u]) => u.email.toLowerCase() === email.toLowerCase())
    return found.length === 1 ? found[0]![0] : 'refused'
  }

  /** As Docs: the owner of an instance is its one account, whatever the sub and the e-mail of the stack */
  private ownerOf(instance: string): string | 'none' | 'refused' {
    const onInstance = this.onInstance(instance)
    if (onInstance.length === 0) return 'none'
    return onInstance.length > 1 ? 'refused' : onInstance[0]![0]
  }

  private onInstance(instance: string) {
    const host = (i: string | null) => (i ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase()
    return [...this.people].filter(([, u]) => host(u.workplace_fqdn) === host(instance))
  }

  async copy(documentId: string, copy: Parameters<Docs['copy']>[1]) {
    this.calls.push(`copy:${documentId}`)
    // The author, when given, is the person who copies: her rights, and the copy is hers
    const who = copy.authorEmail ? this.accountOf(copy.authorEmail, copy.authorInstance) : copy.ownerInstance ? this.ownerOf(copy.ownerInstance) : copy.sub
    if (who === 'none') throw new DocsError(404, 'no_user', 'no_user', true)
    if (who === 'refused') throw new DocsError(403, 'forbidden', 'forbidden', true)
    const known = this.copies.get(copy.key)
    if (known) {
      // As Docs: a known key gives its copy for the same source and the same person only
      if (this.copySources.get(known) !== documentId || this.roleOf(known, who) !== 'owner') throw new DocsError(409, 'key_mismatch', 'key_mismatch', true)
      return { id: known, created: false }
    }
    if (!this.docs.has(documentId)) return null
    await this.getDocument({ sub: who }, documentId)
    const id = `${documentId}-copy${this.next++}`
    this.addDoc(id, copy.title, { accesses: { [who]: 'owner' } })
    this.copies.set(copy.key, id)
    this.copySources.set(id, documentId)
    return { id, created: true }
  }
}
