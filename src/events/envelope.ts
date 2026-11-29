import { z } from 'zod'

/** CloudEvent 1.0, structured JSON mode, as the stack and Docs publish them. */
export const cloudEvent = z.object({
  specversion: z.string(),
  id: z.string().min(1),
  source: z.string().min(1),
  type: z.string().min(1),
  time: z.iso.datetime({ offset: true }).optional(),
  twakeorg: z.string().optional(),
  twakeactor: z.string().optional(),
  data: z.unknown()
})

export type CloudEvent = z.infer<typeof cloudEvent>

/** A platform event has no envelope; its identity is its message id. */
export interface Incoming {
  source: string
  id: string
  /** CloudEvent type, or the routing key of a platform event */
  type: string
  payload: unknown
  actor?: string
  /** When the producer emitted it, for the guards of Docs */
  time?: string
}

export class MalformedEventError extends Error {
  override name = 'MalformedEventError'
}

export const REPLAYED_FROM = 'x-replayed-from'

export interface Delivery {
  exchange: string
  routingKey: string
  messageId?: string
  headers?: Record<string, unknown>
}

/**
 * A message replayed from the dead letter queue is published on the queue of the service itself, by the default
 * exchange: the exchange and routing key it first came in by are in a header. Only from the default exchange.
 */
const origin = (delivery: Delivery): Delivery => {
  const from = delivery.headers?.[REPLAYED_FROM]
  if (delivery.exchange !== '' || typeof from !== 'string') return delivery
  const slash = from.indexOf('/')
  if (slash < 1) return delivery
  return { ...delivery, exchange: from.slice(0, slash), routingKey: from.slice(slash + 1) }
}

export const parseIncoming = (message: unknown, delivery: Delivery): Incoming => {
  const properties = origin(delivery)
  const asEvent = cloudEvent.safeParse(message)
  if (asEvent.success) {
    const e = asEvent.data
    // The handler is chosen by the type: it must be the one the broker routed, from the exchange its family uses
    if (e.type !== properties.routingKey) {
      throw new MalformedEventError(`${properties.exchange}/${properties.routingKey}: the event says it is a ${e.type}`)
    }
    if (/^com\.twake\.(docs|drive)\./.test(e.type) && properties.exchange !== 'activity') {
      throw new MalformedEventError(`${properties.exchange}/${properties.routingKey}: an activity event on another exchange`)
    }
    return { source: e.source, id: e.id, type: e.type, payload: e.data, actor: e.twakeactor, time: e.time }
  }
  if (!properties.messageId) {
    throw new MalformedEventError(
      `${properties.exchange}/${properties.routingKey}: neither a CloudEvent nor a message with an id`
    )
  }
  return { source: 'amqp', id: properties.messageId, type: properties.routingKey, payload: message }
}
