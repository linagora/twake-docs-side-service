import type { Logger } from 'pino'
import type { Resync } from './resync.ts'

export interface Connection {
  connect(): Promise<void>
  stop(): Promise<void>
}

/**
 * One resynchronisation for a scheduled job: connect to publish, run, close.
 * The exit code is 1 when a part failed, so that the job shows it. The close
 * is bounded: a broker connection that does not close must not keep the job
 * alive once its pass is done (seen on docs-drive, 9 minutes after the pass).
 */
export const runOnce = async (deps: {
  resync: Resync
  connection: Connection
  logger: Logger
  closeTimeoutMs?: number
}): Promise<number> => {
  const { resync, connection, logger, closeTimeoutMs = 10_000 } = deps
  await connection.connect()
  let code: number
  try {
    const report = await resync.run()
    code = report.failures > 0 ? 1 : 0
  } catch (err) {
    logger.error({ err }, 'resync failed')
    code = 1
  }
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), closeTimeoutMs)
  })
  try {
    const closed = await Promise.race([connection.stop().then(() => 'closed' as const), timedOut])
    if (closed === 'timeout') logger.warn({ closeTimeoutMs }, 'the broker connection did not close in time: exiting anyway')
  } catch (err) {
    logger.warn({ err }, 'closing the broker connection failed: exiting anyway')
  } finally {
    clearTimeout(timer)
  }
  return code
}
