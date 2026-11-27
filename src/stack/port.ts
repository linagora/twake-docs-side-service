/** What the side service asks the stack: commands on the pointers, and two reads. */

export type PointerOp = 'ensure' | 'remove' | 'trash' | 'restore'

/** One command of a drive.pointer.batch, as the stack reads it. */
export interface PointerItem {
  op: PointerOp
  instance: string
  externalId: string
  fileId?: string
  name?: string
  role?: string
  dirId?: string
  member?: string
  fallback?: { instance: string; folder: string }
  onlyIfExists?: boolean
  /** When the service read what the command brings */
  asOf: string
}

export interface StackPointer {
  fileId: string
  externalId: string
  name: string
  mime: string
  role?: string
  dirId: string
  trashed: boolean
  driveId?: string
  asOf?: string
}

export interface DriveMember {
  instance: string
  email: string
  readOnly: boolean
  status: string
}

export interface SharedDrive {
  id: string
  name: string
  rootIds: string[]
  members: DriveMember[]
}

export interface Stack {
  /** Publish commands, by batches the stack applies at its pace */
  send(items: PointerItem[]): Promise<void>
  /** The pointers of instances; null for an instance the stack does not know */
  pointers(instances: string[]): Promise<Map<string, StackPointer[] | null>>
  /** A shared drive owned by an instance, or null */
  drive(ownerInstance: string, sharingId: string): Promise<SharedDrive | null>
}

export class StackError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'StackError'
  }
}
