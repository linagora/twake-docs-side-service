import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { createDirectory, type Directory, DirectoryError, FakeDirectory } from '../directory/directory.ts'
import { createHealthServer } from './http.ts'

const probes = { ready: () => true, live: () => true }
const logger = pino({ level: 'silent' })
const ask = (directory: Directory, path: string, authorization?: string) =>
  createHealthServer(probes, logger, { token: 'docs-token', directory }).inject({
    method: 'GET',
    url: path,
    headers: authorization ? { authorization } : {}
  })

describe('whether a group lies in an organization, for Docs', () => {
  const directory = new FakeDirectory()
  directory.groups.set('acme/rh', [])
  directory.groups.set('acme/r&d/x', [])

  it('answers yes or no to the token of Docs only', async () => {
    expect((await ask(directory, '/v1/organizations/acme/groups/rh/exists')).statusCode).toBe(401)
    expect((await ask(directory, '/v1/organizations/acme/groups/rh/exists', 'Bearer other')).statusCode).toBe(401)
    const known = await ask(directory, '/v1/organizations/acme/groups/rh/exists', 'Bearer docs-token')
    expect([known.statusCode, known.json()]).toEqual([200, { exists: true }])
    const unknown = await ask(directory, '/v1/organizations/beta/groups/rh/exists', 'Bearer docs-token')
    expect([unknown.statusCode, unknown.json()]).toEqual([200, { exists: false }])
  })

  it('reads an encoded id as one id', async () => {
    const answer = await ask(directory, '/v1/organizations/acme/groups/r%26d%2Fx/exists', 'Bearer docs-token')
    expect(answer.json()).toEqual({ exists: true })
    const long = await ask(directory, `/v1/organizations/acme/groups/${'%C3%A9'.repeat(255)}/exists`, 'Bearer docs-token')
    expect([long.statusCode, long.json()]).toEqual([200, { exists: false }])
  })

  it('asks ldap-rest nothing for a dot segment, and has no answer when ldap-rest has none', async () => {
    const neverCalled = createDirectory({
      ldapRestUrl: 'http://ldap-rest/api',
      ldapRestHmac: { serviceId: 'docs-side-service', secret: 's' },
      fetch: async () => {
        throw new Error('ldap-rest is not asked about a dot segment')
      }
    })
    const dot = await ask(neverCalled, '/v1/organizations/acme/groups/%2E%2E/exists', 'Bearer docs-token')
    expect(dot.statusCode).toBe(404)
    const down = new FakeDirectory()
    down.groupExists = async () => {
      throw new DirectoryError(500, 'down')
    }
    const answer = await ask(down, '/v1/organizations/acme/groups/rh/exists', 'Bearer docs-token')
    expect([answer.statusCode, answer.json()]).toEqual([503, { code: 'directory_unavailable' }])
  })
})
