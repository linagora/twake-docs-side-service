/** What the side service asks the stack: commands on the pointers, published on RabbitMQ. */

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
  /** On an ensure that moves a fileId back to its dirId, the folder the refused move put it in */
  refusedDirId?: string
  member?: string
  /** On an ensure with a dirId, told back by the event of the creation of the file in that folder, and by no other */
  proof?: string
  fallback?: { instance: string; folder: string }
  onlyIfExists?: boolean
  /** Without a fileId, a command aims at the personal pointer of the instance; `drive` aims at the one of a drive it owns (implied by `member`) */
  scope?: 'drive'
  /** An ensure also puts the existing pointer in the trash, or takes it out */
  trashed?: boolean
  /** When the service read what the command brings */
  asOf: string
}

/** A pointer the person is to hold; every other pointer of the scope goes. */
export interface WantedPointer {
  externalId: string
  name: string
  role?: string
  onlyIfExists?: boolean
  trashed?: boolean
}

/** The pointers of the instance, outside the shared drives it owns, brought to `wanted`. */
export interface SyncItem {
  op: 'sync'
  instance: string
  scope: 'personal'
  asOf: string
  wanted: WantedPointer[]
}

export type StackItem = PointerItem | SyncItem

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
  /** A copy made in Drive, until the service takes it in: the file it was copied from */
  copyOf?: string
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
  send(items: StackItem[]): Promise<void>
  /** Ask the owner of a shared drive for its state: the stack answers with a sharing.drive.state event */
  describe(owner: string, sharingId: string): Promise<void>
}
