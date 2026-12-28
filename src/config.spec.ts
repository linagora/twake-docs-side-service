import { describe, expect, it } from 'vitest'
import { batchSizeOf, loadConfig } from './config.ts'

const env = { RABBITMQ_URL: 'amqp://x', DOCS_URL: 'http://docs', DOCS_TOKEN: 't', LDAP_REST_URL: 'http://ldap', LDAP_REST_HMAC_SERVICE_ID: 'docs-side-service', LDAP_REST_HMAC_SECRET: 's', API_TOKEN: 't' }

describe('the batch size', () => {
  it.each([
    ['200', 199],
    ['199', 199],
    [undefined, 199],
    ['50', 50]
  ])('BATCH_SIZE=%s is used as %i', (value, used) => {
    expect(batchSizeOf(loadConfig({ ...env, BATCH_SIZE: value }))).toBe(used)
  })

  it('refuses more than 200', () => {
    expect(() => loadConfig({ ...env, BATCH_SIZE: '201' })).toThrow()
  })
})
