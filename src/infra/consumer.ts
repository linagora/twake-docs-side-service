import { RabbitMQClient } from '@linagora/rabbitmq-client'
import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import type { Router } from '../events/router.ts'
import { bindings, DEAD_LETTER_EXCHANGE, DELIVERY_LIMIT, QUEUE } from '../events/topology.ts'
import type { Publisher } from '../stack/commands.ts'

export interface Consumer extends Publisher {
  /** Connect to publish only, without consuming the queue */
  connect(): Promise<void>
  start(): Promise<void>
  stop(): Promise<void>
  isReady(): boolean
}

export const createConsumer = (config: Config, router: Router, logger: Logger): Consumer => {
  const client = new RabbitMQClient({
    url: config.RABBITMQ_URL,
    prefetch: config.RABBITMQ_PREFETCH,
    maxRetries: 20,
    retryDelay: 1000,
    initMaxAttempts: Infinity,
    logger
  })
  let subscribed = false
  return {
    connect: () => client.init(),
    async start() {
      await client.init()
      const [first, ...more] = bindings
      await client.subscribe(
        first!.exchange,
        first!.routingKey,
        QUEUE,
        async (message, properties) => {
          const outcome = await router.handle(message, properties)
          logger.debug({ type: properties.routingKey, outcome }, 'event')
        },
        {
          bindings: more,
          passiveExchanges: true,
          deadLetterExchange: DEAD_LETTER_EXCHANGE,
          queueArguments: { 'x-delivery-limit': DELIVERY_LIMIT }
        }
      )
      subscribed = true
      logger.info({ queue: QUEUE, bindings: bindings.length }, 'consuming')
    },
    async stop() {
      subscribed = false
      await client.close()
    },
    isReady: () => subscribed && client.isConnected(),
    publish: (exchange, routingKey, message) => client.publish(exchange, routingKey, message)
  }
}
