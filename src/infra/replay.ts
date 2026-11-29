/** Puts the messages of the dead letter queue back where they came from. */

export interface DeadMessage {
  body: Buffer
  headers: Record<string, unknown>
  messageId?: string
  contentType?: string
  ack(): void
  requeue(): void
}

export interface Source {
  /** The next message of the dead letter queue, or null when it is empty */
  next(): Promise<DeadMessage | null>
}

export interface Target {
  /** Publish with confirmation; rejects when no queue takes the message */
  publish(exchange: string, routingKey: string, body: Buffer, properties: { messageId?: string; contentType?: string }): Promise<void>
}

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
  for (let message = await source.next(); message; message = await source.next()) {
    const origin = originOf(message.headers, queue)
    if (!origin) {
      log('a message without x-death stays in the queue')
      kept.push(message)
      continue
    }
    try {
      await target.publish(origin.exchange, origin.routingKey, message.body, { messageId: message.messageId, contentType: message.contentType })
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
