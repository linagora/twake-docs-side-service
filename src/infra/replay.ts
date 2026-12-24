import { REPLAYED_FROM } from '../events/envelope.ts'

/** Puts the messages of the dead letter queue back on the queue of the service, once each. */

export interface DeadMessage {
  body: Buffer
  headers: Record<string, unknown>
  messageId?: string
  contentType?: string
  ack(): void
  requeue(): void
}

export interface Source {
  /** How many messages the dead letter queue holds now: a pass reads no more, whatever it puts back after */
  count: number
  /** The next message of the dead letter queue, or null when it is empty */
  next(): Promise<DeadMessage | null>
}

export interface Target {
  /**
   * Publish on the queue of the service alone, by the default exchange, with confirmation; rejects when the broker
   * does not take it. `replayedFrom` is `exchange/routingKey`, what the message first came in by.
   */
  publish(body: Buffer, properties: { messageId?: string; contentType?: string; replayedFrom: string }): Promise<void>
}

/**
 * The publish options of a replayed message. The user-id is the one of this connection, which the broker checks and
 * the stack reads as the sender: the one of the dead message is not copied.
 */
export const replayOptions = (userId: string, { replayedFrom, ...properties }: Parameters<Target['publish']>[1]) => ({
  persistent: true,
  mandatory: true,
  headers: { [REPLAYED_FROM]: replayedFrom },
  ...properties,
  userId
})

interface Death {
  queue?: string
  exchange?: string
  'routing-keys'?: string[]
}

/** The exchange and routing key a message came in by, as RabbitMQ keeps them in `x-death`. */
export const originOf = (headers: Record<string, unknown>, queue: string): { exchange: string; routingKey: string } | null => {
  const deaths = Array.isArray(headers['x-death']) ? (headers['x-death'] as Death[]) : []
  const death = deaths.find((d) => d.queue === queue) ?? deaths[0]
  const routingKey = death?.['routing-keys']?.[0]
  if (!death?.exchange || !routingKey) return null
  return { exchange: death.exchange, routingKey }
}

/**
 * Every message goes back to its exchange and routing key. One whose origin is unknown, or that the broker does not
 * take, stays in the queue.
 */
export const replay = async (
  source: Source,
  target: Target,
  queue: string,
  log: (line: string) => void = () => {}
): Promise<{ replayed: number; kept: number }> => {
  let replayed = 0
  const kept: DeadMessage[] = []
  // A message that fails again goes back to the tail of the dead letter queue: only the first `count` are read
  for (let read = 0; read < source.count; read++) {
    const message = await source.next()
    if (!message) break
    const origin = originOf(message.headers, queue)
    if (!origin) {
      log('a message without x-death stays in the queue')
      kept.push(message)
      continue
    }
    try {
      JSON.parse(message.body.toString('utf8'))
    } catch {
      log(`${origin.exchange}/${origin.routingKey}: a body that is not JSON stays in the queue`)
      kept.push(message)
      continue
    }
    try {
      await target.publish(message.body, { messageId: message.messageId, contentType: message.contentType, replayedFrom: `${origin.exchange}/${origin.routingKey}` })
    } catch (err) {
      log(`${origin.exchange}/${origin.routingKey} was not taken, the message stays in the queue: ${(err as Error).message}`)
      kept.push(message)
      continue
    }
    message.ack()
    replayed++
  }
  // Back only now: taken again at once, they would be read in a loop
  for (const message of kept) message.requeue()
  return { replayed, kept: kept.length }
}
