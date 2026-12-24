import { beforeEach, describe, expect, it, vi } from 'vitest'

const publish = vi.fn(async () => {})
vi.mock('@linagora/rabbitmq-client', () => ({ RabbitMQClient: class { publish = publish } }))

const { createConsumer } = await import('./consumer.ts')

const consumerFor = (url: string) => createConsumer({ RABBITMQ_URL: url, RABBITMQ_PREFETCH: 4 } as never, {} as never, {} as never)

describe('publishing the commands', () => {
  beforeEach(() => publish.mockClear())

  it('sends the user of the connection as the AMQP user-id', async () => {
    await consumerFor('amqp://docs-side-service:secret@rabbit:5672/').publish('drive', 'drive.pointer.batch', { items: [] })
    expect(publish).toHaveBeenCalledWith('drive', 'drive.pointer.batch', { items: [] }, { mandatory: true, userId: 'docs-side-service' })
  })
})
