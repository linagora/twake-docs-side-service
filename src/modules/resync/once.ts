import type { Logger } from 'pino'
import type { Resync } from './resync.ts'

export interface Connection {
  connect(): Promise<void>
  stop(): Promise<void>
}

/**
 * One resynchronisation for a scheduled job: connect to publish, run, close.
 * The exit code is 1 when a part failed, so that the job shows it.
 */
export const runOnce = async (deps: { resync: Resync; connection: Connection; logger: Logger }): Promise<number> => {
  const { resync, connection, logger } = deps
  await connection.connect()
  try {
    const report = await resync.run()
    return report.failures > 0 ? 1 : 0
  } catch (err) {
    logger.error({ err }, 'resync failed')
    return 1
  } finally {
    await connection.stop()
  }
}
