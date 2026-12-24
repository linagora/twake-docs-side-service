import { describe, expect, it } from 'vitest'
import { originOf, replay, replayOptions, type DeadMessage } from './replay.ts'

const QUEUE = 'twake-docs-side-service'
const dead = (headers: Record<string, unknown>, state: { acked: boolean; requeued: boolean }, messageId?: string, body = '{}'): DeadMessage => ({
  body: Buffer.from(body),
  headers,
  messageId,
  ack: () => void (state.acked = true),
  requeue: () => void (state.requeued = true)
})
const death = (exchange: string, key: string) => ({ 'x-death': [{ queue: QUEUE, exchange, 'routing-keys': [key], reason: 'delivery-limit' }] })
const idle = () => ({ acked: false, requeued: false })

describe('replaying the dead letter queue', () => {
  it('reads the origin of a message in x-death', () => {
    expect(originOf(death('activity', 'com.twake.drive.file.moved.v1'), QUEUE)).toEqual({ exchange: 'activity', routingKey: 'com.twake.drive.file.moved.v1' })
    expect(originOf({}, QUEUE)).toBe(null)
  })

  it('puts each message back on the queue of the service, with its origin in a header, and keeps the ones it cannot', async () => {
    const states = [idle(), idle(), idle(), idle()]
    const messages = [
      dead(death('activity', 'a.v1'), states[0]!),
      dead({}, states[1]!),
      dead(death('auth', 'user.created'), states[2]!, 'm1'),
      dead(death('activity', 'b.v1'), states[3]!, undefined, 'not json')
    ]
    const count = messages.length
    const published: string[] = []
    const report = await replay(
      { count, next: async () => messages.shift() ?? null },
      {
        publish: async (_body, properties) => {
          if (properties.replayedFrom.startsWith('auth/')) throw new Error('unroutable')
          published.push(`${properties.replayedFrom}/${properties.messageId ?? ''}`)
        }
      },
      QUEUE
    )
    expect(report).toEqual({ replayed: 1, kept: 3 })
    expect(published).toEqual(['activity/a.v1/'])
    expect(states.map((s) => [s.acked, s.requeued])).toEqual([[true, false], [false, true], [false, true], [false, true]])
  })

  it('does not read again what it has just put back: a message that fails for good is replayed once per pass', async () => {
    const states = [idle(), idle()]
    const queue = [dead(death('activity', 'bad.v1'), states[0]!), dead(death('activity', 'ok.v1'), states[1]!)]
    let reads = 0
    let publications = 0
    const report = await replay(
      {
        count: queue.length,
        next: async () => {
          if (++reads > 50) return null // the safety net of the test: a loop shows as a count of 50
          return queue.shift() ?? null
        }
      },
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        publish: async (...args: any[]) => {
          publications++
          // The consumer sends the malformed one straight back to the dead letter queue, at the tail
          if (JSON.stringify(args).includes('bad.v1')) queue.push(dead(death('activity', 'bad.v1'), idle()))
        }
      },
      QUEUE
    )
    expect(publications).toBe(2)
    expect(report.replayed).toBe(2)
  })

  it('publishes with the user of its own connection, not the one of the dead message', () => {
    const options = replayOptions('docs-side-service', { messageId: 'm1', replayedFrom: 'activity/a.v1', userId: 'someone-else' } as Parameters<typeof replayOptions>[1])
    expect(options).toMatchObject({ userId: 'docs-side-service', messageId: 'm1', headers: { 'x-replayed-from': 'activity/a.v1' } })
  })
})
