import { DeadLetterError } from '@linagora/rabbitmq-client'
import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { DocsError } from '../product/port.ts'
import { MalformedEventError, parseIncoming } from './envelope.ts'
import { createRouter } from './router.ts'

const silentLogger = pino({ level: 'silent' })

const CREATED = 'com.twake.docs.document.created.v1'

const event = (id: string, type = CREATED) => ({
  specversion: '1.0',
  id,
  source: 'twake://docs',
  type,
  time: '2026-11-24T10:00:00Z',
  twakeactor: 'alice',
  data: { id: 'A' }
})

const activity = (type: string) => ({ exchange: 'activity', routingKey: type })

describe('parseIncoming', () => {
  it('reads a CloudEvent, with its time', () => {
    const parsed = parseIncoming(event('e1'), activity(CREATED))
    expect(parsed).toMatchObject({ source: 'twake://docs', id: 'e1', actor: 'alice', time: '2026-11-24T10:00:00Z', payload: { id: 'A' } })
  })
  it('reads a platform message by its message id and routing key', () => {
    const parsed = parseIncoming({ twakeId: 'bob' }, { exchange: 'auth', routingKey: 'user.created', messageId: 'm1' })
    expect(parsed).toMatchObject({ source: 'amqp', id: 'm1', type: 'user.created' })
  })
  it('refuses a platform message without id', () => {
    expect(() => parseIncoming({}, { exchange: 'auth', routingKey: 'user.created' })).toThrow(MalformedEventError)
  })
  it('refuses a CloudEvent whose type is not the routing key, or an activity event of another exchange', () => {
    expect(() => parseIncoming(event('e1'), activity('x'))).toThrow(MalformedEventError)
    expect(() => parseIncoming(event('e1', 'com.twake.drive.file.moved.v1'), { exchange: 'b2b', routingKey: 'com.twake.drive.file.moved.v1' })).toThrow(MalformedEventError)
  })
  it('reads a message replayed on the queue of the service by what it says it came in by', () => {
    const MOVED = 'com.twake.drive.file.moved.v1'
    const replayed = { exchange: '', routingKey: 'twake-docs-side-service', headers: { 'x-replayed-from': `activity/${MOVED}` } }
    expect(parseIncoming(event('e1', MOVED), replayed)).toMatchObject({ type: MOVED, id: 'e1' })
    expect(parseIncoming({ twakeId: 'bob' }, { ...replayed, messageId: 'm1', headers: { 'x-replayed-from': 'auth/user.created' } })).toMatchObject({ type: 'user.created', id: 'm1' })
    // The rules of C10 stay: the type is the routing key it came in by, and the exchange the one of its family
    expect(() => parseIncoming(event('e1', MOVED), { ...replayed, headers: { 'x-replayed-from': 'activity/other.v1' } })).toThrow(MalformedEventError)
    expect(() => parseIncoming(event('e1', MOVED), { ...replayed, headers: { 'x-replayed-from': `b2b/${MOVED}` } })).toThrow(MalformedEventError)
    expect(() => parseIncoming(event('e1', MOVED), { ...replayed, headers: {} })).toThrow(MalformedEventError)
    // Only the default exchange may say it replays: the header of a message from any other is ignored
    expect(() => parseIncoming(event('e1', MOVED), { exchange: 'b2b', routingKey: MOVED, headers: { 'x-replayed-from': `activity/${MOVED}` } })).toThrow(MalformedEventError)
  })
  it('refuses a CloudEvent whose time is not a date', () => {
    expect(() => parseIncoming({ ...event('e1'), time: 'yesterday' }, activity(CREATED))).toThrow(MalformedEventError)
  })
})

describe('router', () => {
  it('runs the handler of every delivery, and tells the outcome', async () => {
    const seen: string[] = []
    const outcomes: string[] = []
    const router = createRouter(
      { [CREATED]: async (e) => void seen.push(e.id) },
      silentLogger,
      (_type, outcome) => void outcomes.push(outcome)
    )
    expect(await router.handle(event('e1'), activity(CREATED))).toBe('handled')
    // No inbox: a redelivery runs again, the handlers are idempotent
    expect(await router.handle(event('e1'), activity(CREATED))).toBe('handled')
    expect(await router.handle(event('e2', 'com.twake.docs.unknown.v1'), activity('com.twake.docs.unknown.v1'))).toBe('unrouted')
    expect(seen).toEqual(['e1', 'e1'])
    expect(outcomes).toEqual(['handled', 'handled', 'unrouted'])
  })

  it('throws a failure back to the queue, and sends a malformed event to the dead letter queue at once', async () => {
    let attempts = 0
    const UPDATED = 'com.twake.docs.document.updated.v1'
    const router = createRouter(
      {
        [CREATED]: async () => {
          attempts++
          throw new Error('Docs is down')
        },
        [UPDATED]: async () => {
          throw new MalformedEventError('bad payload')
        }
      },
      silentLogger
    )
    await expect(router.handle(event('e1'), activity(CREATED))).rejects.toThrow('Docs is down')
    await expect(router.handle(event('e1'), activity(CREATED))).rejects.toThrow('Docs is down')
    expect(attempts).toBe(2)
    await expect(router.handle(event('e3', UPDATED), activity(UPDATED))).rejects.toBeInstanceOf(DeadLetterError)
    await expect(router.handle({ nope: true }, activity(CREATED))).rejects.toBeInstanceOf(DeadLetterError)
  })

  it('a refusal of Docs on the content of a request is final: dead lettered at once, never tried again', async () => {
    const UPDATED = 'com.twake.docs.document.updated.v1'
    const outcomes: string[] = []
    const router = createRouter(
      {
        [CREATED]: async () => {
          throw new DocsError(400, 'POST /x: 400 {"title":["This field may not be blank."]}', undefined, true)
        },
        [UPDATED]: async () => {
          throw new DocsError(503, 'Docs is down')
        }
      },
      silentLogger,
      (_type, outcome) => void outcomes.push(outcome)
    )
    await expect(router.handle(event('e1'), activity(CREATED))).rejects.toBeInstanceOf(DeadLetterError)
    await expect(router.handle(event('e2', UPDATED), activity(UPDATED))).rejects.not.toBeInstanceOf(DeadLetterError)
    expect(outcomes).toEqual(['dead', 'failed'])
  })

  it('a person Docs does not know is tried again: user.created may make her account meanwhile', async () => {
    const outcomes: string[] = []
    const router = createRouter(
      {
        [CREATED]: async () => {
          throw new DocsError(401, 'GET /x: 401 {"detail":"Unknown user."}', 'unknown_user', true)
        }
      },
      silentLogger,
      (_type, outcome) => void outcomes.push(outcome)
    )
    await expect(router.handle(event('e1'), activity(CREATED))).rejects.not.toBeInstanceOf(DeadLetterError)
    expect(outcomes).toEqual(['failed'])
  })

  it('a handler that sends its event to the dead letter queue is told as dead', async () => {
    const outcomes: string[] = []
    const router = createRouter(
      {
        [CREATED]: async () => {
          throw new DeadLetterError('two accounts')
        }
      },
      silentLogger,
      (_type, outcome) => void outcomes.push(outcome)
    )
    await expect(router.handle(event('e1'), activity(CREATED))).rejects.toBeInstanceOf(DeadLetterError)
    expect(outcomes).toEqual(['dead'])
  })
})
