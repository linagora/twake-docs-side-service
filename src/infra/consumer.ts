import { RabbitMQClient } from '@linagora/rabbitmq-client'
import type { Logger } from 'pino'
import type { Config } from '../config.ts'
import type { Router } from '../events/router.ts'
import { bindings, DEAD_LETTER_EXCHANGE, DELIVERY_LIMIT, QUEUE } from '../events/topology.ts'
import type { Publisher } from '../stack/commands.ts'
import { connectionUser } from './amqp-user.ts'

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
  const userId = connectionUser(config.RABBITMQ_URL)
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
          // 1 s doubling to 60 s: the 20 attempts last about 15 minutes, under the 30 minutes of the consumer timeout of RabbitMQ
          maxRetryDelay: 60_000,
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
    // Mandatory: a command that no queue takes (the stack does not bind drive.pointer.batch yet) is an error, not a silent loss.
    // The user-id, which the broker checks, is how the stack knows the sender of a command: without it, it refuses the command.
    publish: (exchange, routingKey, message) => client.publish(exchange, routingKey, message, { mandatory: true, userId })
  }
}
