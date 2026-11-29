import { describe, expect, it } from 'vitest'
import { originOf, replay, type DeadMessage } from './replay.ts'

const QUEUE = 'twake-docs-side-service'
const dead = (headers: Record<string, unknown>, state: { acked: boolean; requeued: boolean }, messageId?: string): DeadMessage => ({
  body: Buffer.from('{}'),
  headers,
  messageId,
  ack: () => void (state.acked = true),
  requeue: () => void (state.requeued = true)
})
const death = (exchange: string, key: string) => ({ 'x-death': [{ queue: QUEUE, exchange, 'routing-keys': [key], reason: 'delivery-limit' }] })

describe('replaying the dead letter queue', () => {
  it('reads the origin of a message in x-death', () => {
    expect(originOf(death('activity', 'com.twake.drive.file.moved.v1'), QUEUE)).toEqual({ exchange: 'activity', routingKey: 'com.twake.drive.file.moved.v1' })
    expect(originOf({}, QUEUE)).toBe(null)
  })

  it('puts each message back where it came from, and keeps the ones it cannot', async () => {
    const states = [1, 2, 3].map(() => ({ acked: false, requeued: false }))
    const messages = [dead(death('activity', 'a.v1'), states[0]!), dead({}, states[1]!), dead(death('auth', 'user.created'), states[2]!, 'm1')]
    const published: string[] = []
    const report = await replay(
      { next: async () => messages.shift() ?? null },
      {
        publish: async (exchange, key, _body, properties) => {
          if (exchange === 'auth') throw new Error('unroutable')
          published.push(`${exchange}/${key}/${properties.messageId ?? ''}`)
        }
      },
      QUEUE
    )
    expect(report).toEqual({ replayed: 1, kept: 2 })
    expect(published).toEqual(['activity/a.v1/'])
    expect(states.map((s) => [s.acked, s.requeued])).toEqual([[true, false], [false, true], [false, true]])
  })
})
