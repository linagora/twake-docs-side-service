import amqp from 'amqplib'
import { REPLAYED_FROM } from './events/envelope.ts'
import { QUEUE } from './events/topology.ts'
import { replay } from './infra/replay.ts'

/** `node dist/replay-dlq.js`: the messages of the dead letter queue go back to the queue of the service, once each. */
const url = process.env['RABBITMQ_URL']
if (!url) {
  console.error('RABBITMQ_URL is missing')
  process.exit(2)
}

const connection = await amqp.connect(url)
const channel = await connection.createConfirmChannel()
const deadQueue = `${QUEUE}.dlq`
const { messageCount } = await channel.checkQueue(deadQueue)

const report = await replay(
  {
    count: messageCount,
    async next() {
      const got = await channel.get(deadQueue, { noAck: false })
      if (!got) return null
      return {
        body: got.content,
        headers: got.properties.headers ?? {},
        messageId: got.properties.messageId,
        contentType: got.properties.contentType,
        ack: () => channel.ack(got),
        requeue: () => channel.nack(got, false, true)
      }
    }
  },
  {
    // The default exchange, the queue named as the routing key: no other consumer of the exchange it first came in by gets it again
    publish: (body, { replayedFrom, ...properties }) =>
      new Promise<void>((resolve, reject) => {
        channel.publish('', QUEUE, body, { persistent: true, mandatory: true, headers: { [REPLAYED_FROM]: replayedFrom }, ...properties }, (err) => (err ? reject(err) : resolve()))
      })
  },
  deadQueue,
  (line) => console.error(line)
)
console.log(JSON.stringify(report))
await channel.close()
await connection.close()
