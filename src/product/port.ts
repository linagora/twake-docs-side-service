/** What the side service asks Docs. The API client and the fake implement it. */

export type Role = 'reader' | 'commenter' | 'editor' | 'administrator' | 'owner'

export class DocsError extends Error {
  constructor(
    public readonly status: number,
    message: string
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

/** What Docs gives on behalf of a person, through its own API. */
export interface DocSummary {
  id: string
  title: string
  userRole: Role | null
  deleted: boolean
}

export type GestureField = 'title' | 'trash' | 'move'

export interface Docs {
  /** Admin: the entry points of up to 200 people named by sub or e-mail, keyed as asked, within the tree of a document if given */
  entryPoints(people: string[], within?: string): Promise<Record<string, EntryPoints>>
  /** Admin: a document, its people and its grants */
  document(id: string): Promise<DocumentInfo>
  /** Admin: the grants, of one source if given */
  grants(source?: { kind: string; id: string }): Promise<Grant[]>
  /** Admin: every person Docs knows */
  users(): Promise<Person[]>
  /** Admin: the complete members of a grant, read at asOf; DocsError 409 when older than the last ones */
  putGrantMembers(grantId: string, members: Member[], asOf: string): Promise<MembersReport>
  /** Admin: members added to or removed from every grant of a source, at the time of the event */
  postGrantMembers(source: { kind: string; id: string }, change: { add: Member[]; remove: Member[] }, at: string): Promise<MembersReport[]>
  /** Admin: the grant of a shared drive on a document, created if missing */
  ensureDriveGrant(docId: string, grant: { sourceId: string; name: string; ownerInstance: string; role: Role }): Promise<{ id: string }>
  deleteGrant(docId: string, grantId: string): Promise<void>
  ensureUser(user: { sub: string; email: string; workplaceFqdn?: string; organizationId?: string }): Promise<{ id: string; created: boolean }>
  putUserSettings(settings: { email: string; language?: string | null; timezone?: string | null; updatedAt?: string }): Promise<{ applied: boolean }>

  /** On behalf of a person */
  getDocument(sub: string, id: string): Promise<DocSummary>
  updateTitle(sub: string, id: string, title: string): Promise<void>
  trash(sub: string, id: string): Promise<void>
  restore(sub: string, id: string): Promise<void>
  duplicate(sub: string, id: string): Promise<{ id: string }>

  /**
   * Admin: the guard of Docs on the gestures made in Drive. Without `record`
   * it only asks; with it, the date kept becomes `asOf`, after a gesture that
   * succeeded. False when the gesture is not newer than the date kept, or the
   * document is gone.
   */
  gesture(documentId: string, field: GestureField, asOf: string, record?: boolean): Promise<boolean>
  /** Admin: the copy made for a file copied in Drive, key `instance:fileId`, or null */
  copyOf(key: string): Promise<{ id: string } | null>
  /** Admin: remember that the document is the copy of that key */
  recordCopy(documentId: string, key: string): Promise<void>
}
