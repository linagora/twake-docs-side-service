import { describe, expect, it } from 'vitest'
import { createDirectory } from '../directory/directory.ts'
import { createDocsClient } from '../product/api.ts'
import { createStack } from './commands.ts'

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

  it('asks the guard of the gestures, and finds a copy by its key', async () => {
    const calls: { url: string; body: unknown }[] = []
    const docs = createDocsClient({
      baseUrl: 'http://docs',
      token: 't',
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as { field?: string; as_of?: string; key?: string }
        calls.push({ url: String(url), body })
        if (String(url).endsWith('/copies/')) return body.key === 'known' ? json({ id: 'copy-1' }) : json({}, 404)
        if (String(url).includes('/documents/gone/')) return json({}, 404)
        return body.as_of === 'old' ? json({}, 409) : json({ applied: true })
      }
    })
    expect(await docs.gesture('doc-1', 'trash', 'new')).toBe(true)
    expect(await docs.gesture('doc-1', 'trash', 'new', true)).toBe(true)
    expect(await docs.gesture('doc-1', 'trash', 'old')).toBe(false)
    expect(await docs.gesture('gone', 'title', 'new')).toBe(false)
    expect(calls.map((c) => c.body)).toEqual([
      { field: 'trash', as_of: 'new' },
      { field: 'trash', as_of: 'new', record: true },
      { field: 'trash', as_of: 'old' },
      { field: 'title', as_of: 'new' }
    ])
    expect(calls[0]?.url).toBe('http://docs/twake/documents/doc-1/gestures/')
    expect(await docs.copyOf('known')).toEqual({ id: 'copy-1' })
    expect(await docs.copyOf('unknown')).toBe(null)
    await docs.recordCopy('copy-1', 'known')
    expect(calls.at(-1)).toEqual({ url: 'http://docs/twake/documents/copy-1/gestures/', body: { field: 'copied_from', key: 'known', record: true } })
  })
})

describe('the directory', () => {
  it('reads every page of the members of a group, and falls back on the locator', async () => {
    const urls: string[] = []
    const directory = createDirectory({
      ldapRestUrl: 'http://ldap-rest/api',
      ldapRestToken: 't',
      locatorUrl: 'http://settings',
      locatorToken: 'k',
      fetch: async (url) => {
        urls.push(String(url))
        if (String(url).includes('locator')) return String(url).includes('nobody') ? json({}, 404) : json({ workplaceFqdn: 'bob.example.net' })
        const page = Number(new URL(String(url)).searchParams.get('page'))
        return json({ members: [{ uid: `u${page}`, mail: [`U${page}@example.net`], workplaceFqdn: `u${page}.example.net` }], pagination: { totalPages: 2 } })
      }
    })
    expect(await directory.groupMembers('acme', 'rh')).toEqual([
      { email: 'u1@example.net', sub: 'u1', workplaceFqdn: 'u1.example.net' },
      { email: 'u2@example.net', sub: 'u2', workplaceFqdn: 'u2.example.net' }
    ])
    expect(urls[0]).toBe('http://ldap-rest/api/v1/organizations/acme/groups/rh/members?limit=1000&page=1')
    expect(await directory.locate('bob@example.net')).toBe('bob.example.net')
    expect(await directory.locate('nobody@example.net')).toBe(null)
  })
})
