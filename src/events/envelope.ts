import { z } from 'zod'

/** CloudEvent 1.0, structured JSON mode, as the stack and Docs publish them. */
export const cloudEvent = z.object({
  specversion: z.string(),
  id: z.string().min(1),
  source: z.string().min(1),
  type: z.string().min(1),
  time: z.string().optional(),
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

export const parseIncoming = (
  message: unknown,
  properties: { exchange: string; routingKey: string; messageId?: string }
): Incoming => {
  const asEvent = cloudEvent.safeParse(message)
  if (asEvent.success) {
    const e = asEvent.data
    return { source: e.source, id: e.id, type: e.type, payload: e.data, actor: e.twakeactor, time: e.time }
  }
  if (!properties.messageId) {
    throw new MalformedEventError(
      `${properties.exchange}/${properties.routingKey}: neither a CloudEvent nor a message with an id`
    )
  }
  return { source: 'amqp', id: properties.messageId, type: properties.routingKey, payload: message }
}
