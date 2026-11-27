import type { Logger } from 'pino'
import { MalformedEventError, parseIncoming, type Incoming } from './envelope.ts'

export type Outcome = 'handled' | 'unrouted' | 'dropped' | 'failed'

export type Handler = (event: Incoming) => Promise<void>

export interface Router {
  handle(message: unknown, properties: { exchange: string; routingKey: string; messageId?: string }): Promise<Outcome>
}

/**
 * Finds the handler of an event by its type and runs it. There is no inbox:
 * every handler reads the present state and writes the wanted one, so an event
 * handled twice changes nothing. A failure goes back to the queue, and a
 * message that fails for good is dead lettered by the delivery limit.
 */
export const createRouter = (
  routes: Record<string, Handler>,
  logger: Logger,
  onOutcome: (type: string, outcome: Outcome) => void = () => {}
): Router => ({
  async handle(message, properties) {
    let event: Incoming
    try {
      event = parseIncoming(message, properties)
    } catch (err) {
      if (err instanceof MalformedEventError) {
        logger.warn({ err: err.message }, 'malformed event dropped')
        onOutcome(properties.routingKey, 'dropped')
        return 'dropped'
      }
      throw err
    }
    const handler = routes[event.type]
    if (!handler) {
      onOutcome(event.type, 'unrouted')
      return 'unrouted'
    }
    try {
      await handler(event)
    } catch (err) {
      if (err instanceof MalformedEventError) {
        logger.warn({ type: event.type, err: err.message }, 'malformed event dropped')
        onOutcome(event.type, 'dropped')
        return 'dropped'
      }
      onOutcome(event.type, 'failed')
      throw err
    }
    onOutcome(event.type, 'handled')
    return 'handled'
  }
})
