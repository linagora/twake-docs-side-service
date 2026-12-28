import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDirectory, DirectoryError } from '../directory/directory.ts'
import { createDocsClient } from '../product/api.ts'
import { createStack } from './commands.ts'
import type { StackItem } from './port.ts'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('the stack client', () => {
  it('publishes the commands by batches, and asks for the state of a drive', async () => {
    const published: { exchange: string; routingKey: string; message: Record<string, unknown> }[] = []
    const stack = createStack({
      publisher: { publish: async (exchange, routingKey, message) => void published.push({ exchange, routingKey, message }) },
      app: 'docs-side-service',
      mime: 'application/vnd.twake.docs',
      folder: 'Docs',
      batchSize: 2
    })
    const item = (instance: string) => ({ op: 'remove' as const, instance, externalId: 'd', asOf: '2026-11-27T10:00:00Z' })
    await stack.send([item('a'), item('b'), item('c')])
    expect(published.map((p) => [p.exchange, p.routingKey, (p.message['items'] as unknown[]).length])).toEqual([
      ['drive', 'drive.pointer.batch', 2],
      ['drive', 'drive.pointer.batch', 1]
    ])
    expect(published[0]?.message).toMatchObject({ app: 'docs-side-service', mime: 'application/vnd.twake.docs', folder: 'Docs' })
    published.length = 0
    await stack.describe('acme.example.net:4660', 'team')
    expect(published).toEqual([{ exchange: 'drive', routingKey: 'drive.sharing.describe', message: { instance: 'acme.example.net:4660', sharing_id: 'team' } }])
  })

  it('never puts a refused move back in another batch than the remove it comes with', async () => {
    const asOf = '2026-12-28T10:00:00Z'
    const remove = { op: 'remove' as const, instance: 'b', externalId: 'd', fileId: 'f', asOf }
    const back = { op: 'ensure' as const, instance: 'a', externalId: 'd', name: 'D', role: 'owner' as const, dirId: 'x', asOf }
    const other = (externalId: string) => ({ op: 'trash' as const, instance: 'c', externalId, fileId: externalId, asOf })
    const sent = async (batchSize: number, items: StackItem[]) => {
      const published: StackItem[][] = []
      const stack = createStack({
        publisher: { publish: async (_exchange, _routingKey, message) => void published.push(message['items'] as StackItem[]) },
        app: 'docs-side-service',
        mime: 'application/vnd.twake.docs',
        folder: 'Docs',
        batchSize
      })
      await stack.send(items)
      return published
    }
    expect(await sent(1, [remove, back])).toEqual([[remove, back]])
    // The size cut falls between the remove and its move back
    expect(await sent(2, [other('o1'), remove, back, other('o2')])).toEqual([[other('o1'), remove, back], [other('o2')]])
  })
})

describe('the Docs client', () => {
  it('reads the document of a grant as the admin routes name it', async () => {
    const grant = { id: 'g1', document: 'doc-1', source_kind: 'group', source_id: 's', organization_id: 'acme', external_id: 'x', owner_instance: null, role: 'reader' }
    const docs = createDocsClient({
      baseUrl: 'http://docs',
      token: 't',
      fetch: async (url) =>
        String(url).includes('/twake/grants/')
          ? json({ results: [grant], next: null })
          : json({ id: 'doc-1', title: 'T', parent_id: null, root_id: 'doc-1', deleted: false, owners: [], accessors: [], tree_accessors: [], grants: [grant] })
    })
    expect((await docs.grants({ kind: 'group', id: 's' }))[0]?.document_id).toBe('doc-1')
    expect((await docs.document('doc-1')).grants[0]?.document_id).toBe('doc-1')
  })

  it('dates a drive grant, so that Docs refuses it after a newer move', async () => {
    const bodies: Record<string, unknown>[] = []
    const docs = createDocsClient({
      baseUrl: 'http://docs',
      token: 't',
      fetch: async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return String(url).endsWith('/documents/doc-1/grants/') ? json({ id: 'g1' }, 201) : json({}, 404)
      }
    })
    const drive = { sourceId: 'team', name: 'Team', ownerInstance: 'acme.example', role: 'editor' as const }
    expect(await docs.poseDriveGrant('doc-1', { creationProof: 'p' }, '2026-11-29T10:00:00.000Z', drive)).toBe(true)
    expect(bodies[0]).toMatchObject({ source_kind: 'shared_drive', source_id: 'team', creation_proof: 'p', as_of: '2026-11-29T10:00:00.000Z' })
    await docs.poseDriveGrant('doc-1', { copyKey: 'k' }, '2026-11-29T10:00:00.000Z')
    expect(bodies[1]).toEqual({ copy_key: 'k', as_of: '2026-11-29T10:00:00.000Z' })
  })

  it.each([
    [403, { applied: false, reason: 'no_proof' }, false],
    [404, { detail: 'Not found.' }, false],
    [409, { applied: false }, false],
    [403, { detail: 'nope' }, 'throws'],
    [404, '<html>', 'throws'],
    [500, {}, 'throws']
  ])('a grant answered %i %j: %s', async (status, body, end) => {
    const answer = () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' } })
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: async () => answer() })
    const posed = docs.poseDriveGrant('doc-1', { creationProof: 'p' }, '2026-11-29T10:00:00.000Z')
    if (end === 'throws') await expect(posed).rejects.toThrow()
    else expect(await posed).toBe(false)
  })

  it('applies a gesture in one call, and tells a missing document from a missing route', async () => {
    const calls: { url: string; body: unknown }[] = []
    const docs = createDocsClient({
      baseUrl: 'http://docs',
      token: 't',
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as { as_of?: string; key?: string }
        calls.push({ url: String(url), body })
        const u = String(url)
        if (u.includes('/documents/gone/')) return json({ applied: false, reason: 'no_document' }, 404)
        if (u.includes('/documents/noroute/')) return new Response('<html>Not found</html>', { status: 404 })
        if (u.includes('/documents/stranger/')) return json({ applied: false, reason: 'no_user' }, 404)
        if (u.endsWith('/copies/')) return body.key === 'known' ? json({ id: 'copy-1', created: false }) : json({ id: 'copy-2', created: true }, 201)
        if (body.as_of === 'old') return json({ applied: false }, 409)
        if (body.as_of === 'denied') return json({ applied: false, reason: 'forbidden' }, 403)
        return json({ applied: true })
      }
    })
    expect(await docs.applyGesture('doc-1', { field: 'title', asOf: 'new', sub: 'alice', title: 'T' })).toBe('applied')
    expect(await docs.applyGesture('doc-1', { field: 'trash', asOf: 'old', sub: 'alice' })).toBe('stale')
    expect(await docs.applyGesture('doc-1', { field: 'trash', asOf: 'denied', sub: 'alice' })).toBe('forbidden')
    expect(await docs.applyGesture('gone', { field: 'trash', asOf: 'new', sub: 'alice' })).toBe('gone')
    await expect(docs.applyGesture('noroute', { field: 'trash', asOf: 'new', sub: 'alice' })).rejects.toMatchObject({ status: 404 })
    const detail = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: async () => json({ detail: 'No Document matches the given query.' }, 404) })
    await expect(detail.entryPoints(['alice'], 'gone')).rejects.toMatchObject({ status: 404, json: true })
    expect(calls[0]).toEqual({ url: 'http://docs/twake/documents/doc-1/gestures/apply/', body: { field: 'title', as_of: 'new', sub: 'alice', title: 'T' } })
    expect(await docs.copy('doc-1', { key: 'known', sub: 'alice', title: 'T' })).toEqual({ id: 'copy-1', created: false })
    expect(await docs.copy('doc-1', { key: 'new', sub: 'alice', title: 'T' })).toEqual({ id: 'copy-2', created: true })
    expect(await docs.copy('gone', { key: 'k', sub: 'alice', title: 'T' })).toBe(null)
    await expect(docs.copy('noroute', { key: 'k', sub: 'alice', title: 'T' })).rejects.toMatchObject({ status: 404 })
    // A person Docs does not know yet: retried, the copy is not dropped
    await expect(docs.copy('stranger', { key: 'k', sub: 'zoe', title: 'T' })).rejects.toMatchObject({ status: 404, reason: 'no_user' })
    expect(calls.find((c) => c.url.endsWith('/copies/'))?.url).toBe('http://docs/twake/documents/doc-1/copies/')
  })
})

describe('the directory', () => {
  const ldapRestHmac = { serviceId: 'docs-side-service', secret: 'a-secret-of-at-least-thirty-two-chars' }

  afterEach(() => vi.useRealTimers())

  it('reads every page of the members of a group, and falls back on the locator', async () => {
    const calls: { url: string; authorization: string | null }[] = []
    const directory = createDirectory({
      ldapRestUrl: 'http://ldap-rest/api',
      ldapRestHmac,
      locatorUrl: 'http://settings',
      locatorToken: 'k',
      fetch: async (url, init) => {
        calls.push({ url: String(url), authorization: new Headers(init?.headers).get('Authorization') })
        if (String(url).includes('locator')) return String(url).includes('nobody') ? json({}, 404) : json({ workplaceFqdn: 'bob.example.net' })
        const page = Number(new URL(String(url)).searchParams.get('page'))
        return json({ members: [{ uid: `u${page}`, mail: [`U${page}@example.net`], workplaceFqdn: `u${page}.example.net` }], pagination: { totalPages: 2 } })
      }
    })
    expect(await directory.groupMembers('acme', 'rh')).toEqual([
      { email: 'u1@example.net', sub: 'u1', workplaceFqdn: 'u1.example.net' },
      { email: 'u2@example.net', sub: 'u2', workplaceFqdn: 'u2.example.net' }
    ])
    expect(calls[0]?.url).toBe('http://ldap-rest/api/v1/organizations/acme/groups/rh/members?limit=1000&page=1')
    expect(await directory.locate('bob@example.net')).toBe('bob.example.net')
    expect(await directory.locate('nobody@example.net')).toBe(null)
    expect(calls.at(-1)?.authorization).toBe('Bearer k')
  })

  it('signs each call to ldap-rest as its HMAC plugin checks it: prefix and query in the path, no body', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_765_000_000_000)
    const authorizations: (string | null)[] = []
    const directory = createDirectory({
      ldapRestUrl: 'http://ldap-rest/api/',
      ldapRestHmac,
      fetch: async (_url, init) => (authorizations.push(new Headers(init?.headers).get('Authorization')), json({ members: [], pagination: { totalPages: 1 } }))
    })
    await directory.groupMembers('acme', 'r&d')
    const signed = 'GET|/api/v1/organizations/acme/groups/r%26d/members?limit=1000&page=1|1765000000000|'
    const signature = createHmac('sha256', ldapRestHmac.secret).update(signed).digest('hex')
    expect(authorizations).toEqual([`HMAC-SHA256 docs-side-service:1765000000000:${signature}`])
  })

  it('says whether a group lies in the organization, and has no answer when ldap-rest has none', async () => {
    const answering = (status: number) =>
      createDirectory({ ldapRestUrl: 'http://ldap-rest/api', ldapRestHmac, fetch: async () => json({ id: 'rh' }, status) })
    expect(await answering(200).groupExists('acme', 'rh')).toBe(true)
    expect(await answering(404).groupExists('acme', 'rh')).toBe(false)
    expect(await answering(410).groupExists('acme', 'rh')).toBe(false)
    await expect(answering(401).groupExists('acme', 'rh')).rejects.toBeInstanceOf(DirectoryError)
    await expect(answering(500).groupExists('acme', 'rh')).rejects.toBeInstanceOf(DirectoryError)
  })
})
