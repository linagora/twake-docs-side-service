/** The commands the stack applies on the pointers, on the drive exchange. */

export const EXCHANGE = 'drive'
export const ENSURE = 'drive.pointer.ensure'
export const REMOVE = 'drive.pointer.remove'
export const RESTORE = 'drive.pointer.restore'
export const TRASH = 'drive.pointer.trash'
export const READY = 'com.twake.drive.pointer.ready.v1'

export interface EnsureCommand {
  instance: string
  requestId: string
  externalId: string
  name: string
  mime: string
  role?: string
  app: string
  fileId?: string
  dirId?: string
  folder?: string
}

export interface FileCommand {
  instance: string
  requestId: string
  fileId: string
}

export interface Commands {
  ensure(cmd: EnsureCommand): Promise<void>
  remove(cmd: FileCommand): Promise<void>
  restore(cmd: FileCommand): Promise<void>
  trash(cmd: FileCommand): Promise<void>
}

export interface Publisher {
  publish(exchange: string, routingKey: string, message: Record<string, unknown>, options?: { messageId?: string }): Promise<void>
}

export const createCommands = (publisher: Publisher): Commands => ({
  ensure: (cmd) => publisher.publish(EXCHANGE, ENSURE, { ...cmd }, { messageId: cmd.requestId }),
  remove: (cmd) => publisher.publish(EXCHANGE, REMOVE, { ...cmd }, { messageId: cmd.requestId }),
  restore: (cmd) => publisher.publish(EXCHANGE, RESTORE, { ...cmd }, { messageId: cmd.requestId }),
  trash: (cmd) => publisher.publish(EXCHANGE, TRASH, { ...cmd }, { messageId: cmd.requestId })
})

/** For the tests: the commands sent, in order. */
export class FakeCommands implements Commands {
  sent: { type: string; cmd: EnsureCommand | FileCommand }[] = []
  async ensure(cmd: EnsureCommand) {
    this.sent.push({ type: ENSURE, cmd })
  }
  async remove(cmd: FileCommand) {
    this.sent.push({ type: REMOVE, cmd })
  }
  async restore(cmd: FileCommand) {
    this.sent.push({ type: RESTORE, cmd })
  }
  async trash(cmd: FileCommand) {
    this.sent.push({ type: TRASH, cmd })
  }
  ofType(type: string) {
    return this.sent.filter((s) => s.type === type).map((s) => s.cmd)
  }
}
