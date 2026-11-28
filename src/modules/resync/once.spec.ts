import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../config.ts'
import { runOnce } from './once.ts'
import type { Resync } from './resync.ts'

const logger = pino({ level: 'silent' })
const env = { RABBITMQ_URL: 'amqp://x', DOCS_URL: 'http://docs', DOCS_TOKEN: 't', LDAP_REST_URL: 'http://ldap', LDAP_REST_TOKEN: 't' }

describe('the resynchronisation of a scheduled job', () => {
  it('runs once between a connection and its close, and fails the job on a failure', async () => {
    const calls: string[] = []
    const connection = { connect: async () => void calls.push('connect'), stop: async () => void calls.push('stop') }
    const resync = (failures: number): Resync => ({
      run: async () => {
        calls.push('run')
        return { people: 3, grants: 1, failures }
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

  it('is off unless asked, and the replicas can turn their own off', () => {
    expect(loadConfig(env).RESYNC_ONCE).toBe(false)
    expect(loadConfig({ ...env, RESYNC_ONCE: 'true' }).RESYNC_ONCE).toBe(true)
    expect(loadConfig({ ...env, RESYNC_START_DELAY_SECONDS: '0' }).RESYNC_START_DELAY_SECONDS).toBe(0)
  })
})
