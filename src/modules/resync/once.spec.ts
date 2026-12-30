import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../config.ts'
import { runOnce } from './once.ts'
import type { Resync } from './resync.ts'

const logger = pino({ level: 'silent' })
const env = { RABBITMQ_URL: 'amqp://x', DOCS_URL: 'http://docs', DOCS_TOKEN: 't', LDAP_REST_URL: 'http://ldap', LDAP_REST_HMAC_SERVICE_ID: 'docs-side-service', LDAP_REST_HMAC_SECRET: 's', API_TOKEN: 't' }

describe('the resynchronisation of a scheduled job', () => {
  it('runs once between a connection and its close, and fails the job on a failure', async () => {
    const calls: string[] = []
    const connection = { connect: async () => void calls.push('connect'), stop: async () => void calls.push('stop') }
    const resync = (failures: number): Resync => ({
      run: async () => {
        calls.push('run')
        return { people: 3, grants: 1, restored: 0, failures }
      }
    })
    expect(await runOnce({ resync: resync(0), connection, logger })).toBe(0)
    expect(calls).toEqual(['connect', 'run', 'stop'])
    expect(await runOnce({ resync: resync(2), connection, logger })).toBe(1)
    const broken: Resync = { run: async () => Promise.reject(new Error('docs down')) }
    calls.length = 0
    expect(await runOnce({ resync: broken, connection, logger })).toBe(1)
    expect(calls).toEqual(['connect', 'stop'])
  })

  it('gives the hand back when the connection never closes, and leaves no timer behind', async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const before = timers()
    const stuck = { connect: async () => {}, stop: () => new Promise<void>(() => {}) }
    const resync: Resync = { run: async () => ({ people: 0, grants: 0, restored: 0, failures: 0 }) }
    const started = Date.now()
    expect(await runOnce({ resync, connection: stuck, logger, closeTimeoutMs: 50 })).toBe(0)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(timers()).toBe(before)
    // A close that resolves clears its timer too
    const quick = { connect: async () => {}, stop: async () => {} }
    expect(await runOnce({ resync, connection: quick, logger, closeTimeoutMs: 60_000 })).toBe(0)
    expect(timers()).toBe(before)
  })

  it('is off unless asked, and a replica runs no pass of its own unless asked', () => {
    expect(loadConfig(env).RESYNC_ONCE).toBe(false)
    expect(loadConfig({ ...env, RESYNC_ONCE: 'true' }).RESYNC_ONCE).toBe(true)
    expect(loadConfig(env).RESYNC_START_DELAY_SECONDS).toBe(0)
    expect(loadConfig({ ...env, RESYNC_START_DELAY_SECONDS: '60' }).RESYNC_START_DELAY_SECONDS).toBe(60)
  })
})
