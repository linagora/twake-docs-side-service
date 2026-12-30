/** What the side service asks Docs. The API client and the fake implement it. */

export type Role = 'reader' | 'commenter' | 'editor' | 'administrator' | 'owner'

export class DocsError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** The `reason` of a JSON body: a 404 without one is a missing route, not a missing document */
    public readonly reason?: string,
    /** The body was JSON: a 404 with one is Docs answering, without one a route it does not have */
    public readonly json = false
  ) {
    super(message)
    this.name = 'DocsError'
  }
}

/** A person as Docs names them; `workplace_fqdn` is the domain of their instance. */
export interface Person {
  sub: string | null
  email: string | null
  workplace_fqdn?: string | null
}

export interface EntryPoint {
  id: string
  title: string
  role: Role
  deleted: boolean
  /** The person already sees the document through a shared drive holding it (S2) */
  in_drive: boolean
}

export interface EntryPoints {
  workplace_fqdn: string | null
  entry_points: EntryPoint[]
  /** The documents of the asked tree that are not an entry point of the person */
  others: string[]
}

export interface Grant {
  id: string
  document_id: string
  source_kind: 'group' | 'shared_drive' | string
  source_id: string
  organization_id: string | null
  external_id: string | null
  owner_instance: string | null
  name?: string
  role: Role
}

export interface DocumentInfo {
  id: string
  title: string
  parent_id: string | null
  root_id: string
  deleted: boolean
  owners: Person[]
  /** People with an access on the document or an ancestor */
  accessors: (Person & { managed?: boolean })[]
  /** People with an access anywhere in the tree of the document */
  tree_accessors: Person[]
  grants: Grant[]
}

export interface Member {
  email: string
  sub?: string | null
  workplace_fqdn?: string | null
  read_only?: boolean
}

export interface MembersReport {
  document_id: string
  member_count: number
  /** People whose access appeared or whose role changed */
  changed: (Person & { role?: Role })[]
  removed: Person[]
}

export interface RecomputeReport {
  documents: number
  restored: number
  removed: number
  next: string | null
}

/** What Docs gives on behalf of a person, through its own API. */
export interface DocSummary {
  id: string
  title: string
  userRole: Role | null
  deleted: boolean
}

export interface OnBehalf {
  sub?: string
  instance?: string
}

export interface Gesture {
  field: 'trash' | 'restore' | 'title' | 'move'
  asOf: string
  /** Absent for a move on an instance without an owner */
  sub?: string
  title?: string
  /** The member of a drive who did the gesture: Docs checks that she may manage the document (403 if not, or unknown) */
  authorEmail?: string
  /** Her instance: with the e-mail it names one account, the e-mail alone does not (403 without it) */
  authorInstance?: string
  /** A gesture of the owner of the instance: the sub of the stack is not the one of Docs, which finds her by her instance */
  ownerInstance?: string
  ownerEmail?: string
  /** Move: the sharing id of the drive left, and the drive arrived in */
  left?: string
  /** With the members of the drive entered, read at members_as_of, when the stack gives them */
  arrived?: { source_id: string; owner_instance: string; name: string; members?: Member[]; members_as_of?: string }
}

export interface DriveGrant {
  sourceId: string
  name: string
  ownerInstance: string
  role: Role
}

export type GestureResult ='applied' | 'stale' | 'forbidden' | 'gone'

export interface Docs {
  /** Admin: the entry points of up to 200 people named by sub or e-mail, keyed as asked, within the tree of a document if given */
  entryPoints(people: string[], within?: string, instances?: string[]): Promise<Record<string, EntryPoints>>
  /** Admin: a document, its people and its grants */
  document(id: string): Promise<DocumentInfo>
  /** Admin: the grants, of one source if given */
  grants(source?: { kind: string; id: string }): Promise<Grant[]>
  /** Admin: every person Docs knows */
  users(): Promise<Person[]>
  /** Admin: the complete members of a grant, read at asOf; DocsError 409 when older than the last ones */
  putGrantMembers(grantId: string, members: Member[], asOf: string): Promise<MembersReport>
  /** Admin: the complete members of every grant of a source, read at asOf. Only the grants it changes are reported: a grant with a newer list is left, one whose members stay the same takes the date only. An owner named apart from the members keeps what a list taking her off gave her */
  putSourceMembers(source: { kind: string; id: string }, members: Member[], asOf: string, owner?: Member): Promise<MembersReport[]>
  /** Admin, for the night: brings the accesses of a batch of documents with grants back to what the grants give, without e-mail; next is null at the end */
  recomputeGrantAccesses(after: string | null, limit: number): Promise<RecomputeReport>
  /** Admin: members added to or removed from every grant of a source, at the time of the event */
  postGrantMembers(source: { kind: string; id: string }, change: { add: Member[]; remove: Member[] }, at: string): Promise<MembersReport[]>
  /**
   * Admin: the grant of a shared drive on a document, against the proof of its creation, used up with or without a
   * drive, or the key of its copy. False when the proof is worth nothing, or the document was moved since or is in the
   * trash or gone: a normal end
   */
  poseDriveGrant(docId: string, by: { creationProof: string } | { copyKey: string }, asOf: string, drive?: DriveGrant): Promise<boolean>
  deleteGrant(docId: string, grantId: string): Promise<void>
  ensureUser(user: { sub: string; email: string; workplaceFqdn?: string; organizationId?: string }): Promise<{ id: string; created: boolean }>
  putUserSettings(settings: { email: string; language?: string | null; timezone?: string | null; updatedAt?: string }): Promise<{ applied: boolean }>
  /** Admin: a person's e-mail changed in the directory; a 409 when two accounts hold the e-mails of this person */
  changeEmail(change: { previousEmail: string; email: string; asOf: string }): Promise<{ changed: boolean; documents: MembersReport[] }>

  /** On behalf of a person: Docs finds her by her instance when given, as the sub of the stack may not be its own */
  getDocument(person: OnBehalf, id: string): Promise<DocSummary>

  /**
   * Admin: a gesture made in Drive, done by Docs on behalf of a person and
   * dated, in one transaction. `stale` when `asOf` is older than the date kept
   * (the same date is a replay), `forbidden` when the person may not (the date
   * is not kept), `gone` when the document or the person is unknown.
   */
  applyGesture(documentId: string, gesture: Gesture): Promise<GestureResult>
  /** Admin: the copy of a document for a file copied in Drive, key `instance:fileId`: made once, found again by its key. Null when the document is gone */
  copy(documentId: string, copy: { key: string; sub: string; title: string } & Pick<Gesture, 'authorEmail' | 'authorInstance' | 'ownerInstance' | 'ownerEmail'>): Promise<{ id: string; created: boolean } | null>
}
