import pino from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDirectory } from '../directory/directory.ts'
import { DRIVE } from '../events/topology.ts'
import { FakeDocs } from '../product/fake.ts'
import { FakeStack } from '../stack/commands.ts'
import { createGrants } from './grants/grants.ts'
import { platformRoutes } from './platform-events.ts'
import { createPointers } from './pointers/reconcile.ts'

const logger = pino({ level: 'silent' })
const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service', batchSize: 200 }
const ALICE = 'alice.example.net'
const BOB = 'bob.example.net'
const at = (s: number) => new Date(Date.UTC(2026, 11, 24, 10, 0, s)).toISOString()

const setup = () => {
  const docs = new FakeDocs()
  const stack = new FakeStack()
  const directory = new FakeDirectory()
  const pointers = createPointers({ docs, stack, directory, options, logger })
  const grants = createGrants({ docs, stack, directory, pointers, logger })
  const routes = platformRoutes({ docs, pointers, grants, languageOverrides: {}, logger })
  const state = (payload: object) => routes[DRIVE.driveState]!({ source: 'test', id: 'e', type: DRIVE.driveState, payload, time: at(0) })
  return { docs, stack, state }
}

const owner = { member: `https://${ALICE}`, email: 'alice@example.net', read_only: false, status: 'owner' }
const live = {
  sharing_id: 'team',
  instance: ALICE,
  members: [owner, { member: `https://${BOB}`, email: 'bob@example.net', read_only: false, status: 'ready' }],
  at: at(1)
}
const ended = (s: number, extra: object = {}) => ({ ...live, ended: true, org_drive: false, members: [], owner, at: at(s), ...extra })

describe('the end of a drive whose state names its owner', () => {
  let t: ReturnType<typeof setup>
  // A document a member made in the drive, which its owner reaches through the drive alone
  beforeEach(async () => {
    t = setup()
    for (const who of ['alice', 'bob', 'erin']) t.docs.addUser(who, `${who}@example.net`)
    t.docs.addDoc('N', 'Notes', { accesses: { erin: 'owner' } })
    t.docs.addGrant('N', { source_kind: 'shared_drive', source_id: 'team', role: 'editor', owner_instance: ALICE })
    await t.state(live)
    t.stack.put(BOB, { externalId: 'N', name: 'Notes.docs-note' })
  })

  it('leaves her the document and its pointer, and takes both from the member', async () => {
    await t.state(ended(2))
    expect([t.docs.roleOf('N', 'alice'), t.docs.roleOf('N', 'bob')]).toEqual(['editor', null])
    expect([t.stack.names(ALICE), t.stack.names(BOB)]).toEqual([['Notes.docs-note'], []])
  })

  it('brings her in step within the document reported, without a full sync', async () => {
    const before = t.docs.calls.length
    await t.state(ended(2))
    const reads = t.docs.calls.slice(before).filter((c) => c.startsWith('entryPoints:'))
    // She and the member who lost it, within N, twice as in any reconcile
    expect(reads).toEqual(['entryPoints:bob,alice@example.net@N', 'entryPoints:bob,alice@example.net@N'])
  })

  it('reads the address of the owner, sent with a trailing slash, as her instance', async () => {
    const sent = vi.spyOn(t.docs, 'putSourceMembers')
    await t.state(ended(2, { owner: { ...owner, member: `https://${ALICE}/` } }))
    expect(sent.mock.calls[0]![3]).toMatchObject({ workplace_fqdn: ALICE })
  })

  it('gives nothing back to an owner who lost the document since', async () => {
    await t.state(ended(2))
    t.docs.docs.get('N')!.accesses.delete('alice')
    for (const s of [2, 1, 3]) await t.state(ended(s))
    expect(t.docs.roleOf('N', 'alice')).toBe(null)
  })

  it.each([
    ['without ended', { ended: undefined }],
    ['of an organization', { org_drive: true }]
  ])('ignores the owner of a state %s', async (_, extra) => {
    await t.state(ended(2, extra))
    expect(t.docs.roleOf('N', 'alice')).toBe(null)
  })
})
