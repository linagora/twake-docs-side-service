import { describe, expect, it } from 'vitest'
import { createDirectory } from '../directory/directory.ts'
import { createStack } from './commands.ts'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('the stack client', () => {
  it('publishes the commands by batches, and reads the pointers of instances by batches', async () => {
    const published: { routingKey: string; items: unknown[] }[] = []
    const asked: string[][] = []
    const stack = createStack({
      publisher: { publish: async (_exchange, routingKey, message) => void published.push({ routingKey, items: message['items'] as unknown[] }) },
      adminUrl: 'http://stack:6060',
      adminUser: 'admin',
      adminPassword: 'secret',
      app: 'docs-side-service',
      mime: 'application/vnd.twake.docs',
      folder: 'Docs',
      batchSize: 2,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { instances: string[] }
        asked.push(body.instances)
        expect(new Headers(init?.headers).get('Authorization')).toBe(`Basic ${Buffer.from('admin:secret').toString('base64')}`)
        return json({ instances: Object.fromEntries(body.instances.map((i) => [i, i === 'gone' ? { error: 'not found' } : []])) })
      }
    })
    const item = (instance: string) => ({ op: 'remove' as const, instance, externalId: 'd', asOf: '2026-11-27T10:00:00Z' })
    await stack.send([item('a'), item('b'), item('c')])
    expect(published.map((p) => [p.routingKey, p.items.length])).toEqual([
      ['drive.pointer.batch', 2],
      ['drive.pointer.batch', 1]
    ])
    const pointers = await stack.pointers(['a', 'b', 'gone'])
    expect(asked).toEqual([['a', 'b'], ['gone']])
    expect(pointers.get('a')).toEqual([])
    expect(pointers.get('gone')).toBe(null)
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
