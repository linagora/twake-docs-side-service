import { DeadLetterError } from '@linagora/rabbitmq-client'
import type { Logger } from 'pino'
import { DocsError } from '../product/port.ts'
import { MalformedEventError, parseIncoming, type Delivery, type Incoming } from './envelope.ts'

export type Outcome = 'handled' | 'unrouted' | 'dead' | 'failed'

export type Handler = (event: Incoming) => Promise<void>

export interface Router {
  handle(message: unknown, properties: Delivery): Promise<Outcome>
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
        logger.warn({ err: err.message }, 'malformed event sent to the dead letter queue')
        onOutcome(properties.routingKey, 'dead')
        throw new DeadLetterError(err.message, { cause: err })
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
        logger.warn({ type: event.type, err: err.message }, 'malformed event sent to the dead letter queue')
        onOutcome(event.type, 'dead')
        throw new DeadLetterError(err.message, { cause: err })
      }
      // Docs refused what the request says: the same request will never pass
      if (err instanceof DocsError && (err.status === 400 || err.status === 422)) {
        logger.warn({ type: event.type, err: err.message }, 'refused by Docs, sent to the dead letter queue')
        onOutcome(event.type, 'dead')
        throw new DeadLetterError(err.message, { cause: err })
      }
      if (err instanceof DeadLetterError) {
        onOutcome(event.type, 'dead')
        throw err
      }
      onOutcome(event.type, 'failed')
      throw err
    }
    onOutcome(event.type, 'handled')
    return 'handled'
  }
})
