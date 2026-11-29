import amqp from 'amqplib'
import { replay } from './infra/replay.ts'
import { QUEUE } from './events/topology.ts'

/** `node dist/replay-dlq.js`: the messages of the dead letter queue go back to where they came from. */
const url = process.env['RABBITMQ_URL']
if (!url) {
  console.error('RABBITMQ_URL is missing')
  process.exit(2)
}

const connection = await amqp.connect(url)
const channel = await connection.createConfirmChannel()
const deadQueue = `${QUEUE}.dlq`

const report = await replay(
  {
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
    publish: (exchange, routingKey, body, properties) =>
      new Promise<void>((resolve, reject) => {
        channel.publish(exchange, routingKey, body, { persistent: true, mandatory: true, ...properties }, (err) => (err ? reject(err) : resolve()))
      })
  },
  deadQueue,
  (line) => console.error(line)
)
console.log(JSON.stringify(report))
await channel.close()
await connection.close()
