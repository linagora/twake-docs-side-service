/** What the side service asks Docs. The API client and the fake implement it. */

export type Role = 'reader' | 'commenter' | 'editor' | 'administrator' | 'owner'

export interface DocSummary {
  id: string
  title: string
  userRole: Role | null
  depth: number
  deleted: boolean
}

export interface ManagedAccess {
  email: string
  role: Exclude<Role, 'owner'>
}

export interface ManagedAccessesReport {
  created: string[]
  updated: string[]
  removed: string[]
  invited: string[]
  unknown: string[]
}

export class DocsError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'DocsError'
  }
}

export interface AccessSummary {
  sub: string | null
  email: string | null
  role: Role
  /** The document the access is posed on: the one asked, or an ancestor */
  documentId: string
}

export interface Docs {
  /** `GET /documents/` on behalf of a person: their entry points, every page */
  listEntryPoints(sub: string): Promise<DocSummary[]>
  /** The accesses of a document, inherited ones included, as its owner sees them */
  listAccesses(sub: string, id: string): Promise<AccessSummary[]>
  getDocument(sub: string, id: string): Promise<DocSummary>
  updateTitle(sub: string, id: string, title: string): Promise<void>
  trash(sub: string, id: string): Promise<void>
  restore(sub: string, id: string): Promise<void>
  duplicate(sub: string, id: string): Promise<{ id: string }>
  /** Admin routes of the twake app of the Docs image */
  ensureUser(user: {
    sub: string
    email: string
    fullName?: string
    language?: string
  }): Promise<{ id: string; created: boolean }>
  putUserSettings(settings: {
    email: string
    language?: string | null
    timezone?: string | null
  }): Promise<{ applied: boolean }>
  putManagedAccesses(docId: string, accesses: ManagedAccess[]): Promise<ManagedAccessesReport>
  ensureSharedDriveGrant(
    docId: string,
    grant: { sourceId: string; name: string; role: Role; memberCount?: number }
  ): Promise<{ id: string }>
  deleteGrant(docId: string, grantId: string): Promise<void>
  patchGrant(grantId: string, patch: { memberCount: number }): Promise<void>
}
