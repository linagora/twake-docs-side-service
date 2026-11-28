import pino from 'pino'
import { beforeEach, describe, expect, it } from 'vitest'
import { FakeDirectory } from '../directory/directory.ts'
import type { Incoming } from '../events/envelope.ts'
import type { Handler } from '../events/router.ts'
import { DOCS, DRIVE, PLATFORM } from '../events/topology.ts'
import { FakeDocs } from '../product/fake.ts'
import { FakeStack } from '../stack/commands.ts'
import { docsRoutes } from './docs-events.ts'
import { driveRoutes } from './drive-events.ts'
import { createGrants, groupDocId } from './grants/grants.ts'
import { platformRoutes } from './platform-events.ts'
import { createPointers } from './pointers/reconcile.ts'
import { createResync } from './resync/resync.ts'

const logger = pino({ level: 'silent' })
const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service', batchSize: 200 }
const ALICE = 'alice.example.net'
const BOB = 'bob.example.net'
const ERIN = 'erin.example.net'
const ACME = 'acme.example.net'

const setup = (batchSize = 200) => {
  const docs = new FakeDocs()
  const stack = new FakeStack()
  const directory = new FakeDirectory()
  const opts = { ...options, batchSize }
  const pointers = createPointers({ docs, stack, directory, options: opts, logger })
  const grants = createGrants({ docs, stack, directory, pointers, logger })
  const routes: Record<string, Handler> = {
    ...docsRoutes({ docs, pointers, grants, options: opts, logger }),
    ...driveRoutes({ docs, stack, pointers, options: opts, logger }),
    ...platformRoutes({ docs, pointers, languageOverrides: {}, logger })
  }
  let n = 0
  const emit = async (type: string, payload: unknown, actor?: string) => {
    const event: Incoming = { source: 'test', id: `e${n++}`, type, payload, actor, time: new Date(Date.now() + n).toISOString() }
    await routes[type]!(event)
  }
  const resync = createResync({ docs, pointers, grants, batchSize, logger })
  for (const who of ['alice', 'bob', 'erin', 'frank']) docs.addUser(who, `${who}@example.net`)
  return { docs, stack, directory, emit, resync }
}

const access = (docId: string, sub: string, extra: Record<string, unknown> = {}) => ({
  document_id: docId,
  sub,
  email: `${sub}@example.net`,
  workplace_fqdn: `${sub}.example.net`,
  role: 'reader',
  ...extra
})

describe('stories, without a database', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
  })

  it('C4: a document created in Docs gives its creator a pointer', async () => {
    t.docs.addDoc('A', 'Plan', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.documentCreated, { id: 'A', title: 'Plan', parent_id: null, creator: 'alice' })
    expect(t.stack.names(ALICE)).toEqual(['Plan.docs-note'])
    expect(t.stack.pointerOf(ALICE, 'A')?.role).toBe('owner')
  })

  it('P3, P4, P8: a sub-page shared alone, then its parent, then the parent taken back', async () => {
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    t.docs.addDoc('A1', 'A1', { parent: 'A' })
    t.docs.docs.get('A1')!.accesses.set('bob', { role: 'editor', managed: false })
    await t.emit(DOCS.accessCreated, access('A1', 'bob'))
    expect(t.stack.names(BOB)).toEqual(['A1.docs-note'])
    t.docs.docs.get('A')!.accesses.set('bob', { role: 'reader', managed: false })
    await t.emit(DOCS.accessCreated, access('A', 'bob'))
    expect(t.stack.names(BOB)).toEqual(['A.docs-note'])
    t.docs.docs.get('A')!.accesses.delete('bob')
    await t.emit(DOCS.accessDeleted, access('A', 'bob'))
    expect(t.stack.names(BOB)).toEqual(['A1.docs-note'])
  })

  it('two sibling sub-pages give two pointers, then the parent one', async () => {
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    t.docs.addDoc('A1', 'A1', { parent: 'A', accesses: { bob: 'reader' } })
    t.docs.addDoc('A2', 'A2', { parent: 'A', accesses: { bob: 'reader' } })
    await t.emit(DOCS.accessCreated, access('A1', 'bob'))
    await t.emit(DOCS.accessCreated, access('A2', 'bob'))
    expect(t.stack.names(BOB)).toEqual(['A1.docs-note', 'A2.docs-note'])
    t.docs.docs.get('A')!.accesses.set('bob', { role: 'reader', managed: false })
    await t.emit(DOCS.accessCreated, access('A', 'bob'))
    expect(t.stack.names(BOB)).toEqual(['A.docs-note'])
  })

  it('G1, G2, G3: a group grant, a member added, a member removed; the managed access events are ignored', async () => {
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner' } })
    t.directory.groups.set('acme/rh', [
      { email: 'bob@example.net', sub: 'bob', workplaceFqdn: BOB },
      { email: 'erin@example.net', sub: 'erin', workplaceFqdn: ERIN }
    ])
    const source = groupDocId('acme', 'rh')
    const grantId = t.docs.addGrant('G', { source_kind: 'group', source_id: source, organization_id: 'acme', external_id: 'rh', role: 'reader' })
    await t.emit(DOCS.grantCreated, { document_id: 'G', grant_id: grantId, source_kind: 'group', source_id: source, organization_id: 'acme', external_id: 'rh', role: 'reader' })
    expect(t.docs.roleOf('G', 'bob')).toBe('reader')
    expect(t.stack.names(BOB)).toEqual(['G.docs-note'])
    expect(t.stack.names(ERIN)).toEqual(['G.docs-note'])
    const batches = t.stack.batches
    // The access events of the grant change nothing more
    await t.emit(DOCS.accessCreated, access('G', 'bob', { managed: true }))
    expect(t.stack.batches).toBe(batches)

    t.docs.addUser('frank', 'frank@example.net')
    // Events after the read of the complete list
    await t.emit(PLATFORM.groupMemberAdded, { organizationId: 'acme', id: 'rh', timestamp: '2099-01-01T00:00:00Z', members: [{ username: 'frank', email: 'frank@example.net', workplaceFqdn: 'frank.example.net' }] })
    expect(t.stack.names('frank.example.net')).toEqual(['G.docs-note'])
    await t.emit(PLATFORM.groupMemberRemoved, { organizationId: 'acme', id: 'rh', timestamp: '2099-01-01T00:00:01Z', members: [{ username: 'erin', email: 'erin@example.net' }] })
    expect(t.docs.roleOf('G', 'erin')).toBe(null)
    expect(t.stack.names(ERIN)).toEqual([])
  })

  it('B4: a member added and removed, delivered the other way round, ends without access', async () => {
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner' } })
    const source = groupDocId('acme', 'rh')
    t.docs.addGrant('G', { source_kind: 'group', source_id: source, organization_id: 'acme', external_id: 'rh', role: 'reader' })
    await t.emit(PLATFORM.groupMemberRemoved, { organizationId: 'acme', id: 'rh', timestamp: '2026-11-27T10:00:01Z', members: [{ email: 'bob@example.net' }] })
    await t.emit(PLATFORM.groupMemberAdded, { organizationId: 'acme', id: 'rh', timestamp: '2026-11-27T10:00:00Z', members: [{ username: 'bob', email: 'bob@example.net', workplaceFqdn: BOB }] })
    expect(t.docs.roleOf('G', 'bob')).toBe(null)
    expect(t.stack.names(BOB)).toEqual([])
  })

  it('B5: a member added while the complete list of the grant is being written keeps the access', async () => {
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner' } })
    const source = groupDocId('acme', 'rh')
    const grantId = t.docs.addGrant('G', { source_kind: 'group', source_id: source, organization_id: 'acme', external_id: 'rh', role: 'reader' })
    // The list read at T0 has no bob; bob joins at T1; the list is written after
    await t.emit(PLATFORM.groupMemberAdded, { organizationId: 'acme', id: 'rh', timestamp: '2099-01-01T00:00:01Z', members: [{ username: 'bob', email: 'bob@example.net', workplaceFqdn: BOB }] })
    await t.docs.putGrantMembers(grantId, [], '2099-01-01T00:00:00Z')
    expect(t.docs.roleOf('G', 'bob')).toBe('reader')
    expect(t.stack.names(BOB)).toEqual(['G.docs-note'])
  })

  it('G4, G9: a direct access wins over a group, the strongest group role wins', async () => {
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner', erin: 'editor' } })
    const rh = t.docs.addGrant('G', { source_kind: 'group', source_id: 'rh', organization_id: 'acme', external_id: 'rh', role: 'reader' })
    const sales = t.docs.addGrant('G', { source_kind: 'group', source_id: 'sales', organization_id: 'acme', external_id: 'sales', role: 'editor' })
    await t.docs.putGrantMembers(rh, [{ email: 'erin@example.net' }, { email: 'bob@example.net' }], '2026-11-27T10:00:00Z')
    await t.docs.putGrantMembers(sales, [{ email: 'bob@example.net' }], '2026-11-27T10:00:00Z')
    expect(t.docs.roleOf('G', 'erin')).toBe('editor')
    expect(t.docs.docs.get('G')!.accesses.get('erin')?.managed).toBe(false)
    expect(t.docs.roleOf('G', 'bob')).toBe('editor')
    await t.docs.putGrantMembers(sales, [], '2026-11-27T10:00:01Z')
    expect(t.docs.roleOf('G', 'bob')).toBe('reader')
  })

  it('S2, S4: a member of the drive holding the document sees it there, without a personal pointer', async () => {
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner', bob: 'reader' } })
    await t.emit(DOCS.accessCreated, access('S', 'bob'))
    expect(t.stack.names(BOB)).toEqual(['S.docs-note'])
    t.stack.addDrive(ACME, { id: 'team', name: 'Équipe', rootIds: ['root'], members: [{ instance: BOB, email: 'bob@example.net', readOnly: false, status: 'ready' }] })
    t.stack.put(ACME, { externalId: 'S', name: 'S.docs-note', dirId: 'root', driveId: 'team' })
    // The pointer arrives in the drive: Drive moved it, the stack tells it
    await t.emit(DRIVE.fileMoved, { id: t.stack.pointerOf(ACME, 'S')!.fileId, instance: ACME, name: 'S.docs-note', metadata: { externalId: 'S' }, drive_id: 'team', from: { id: 'x', instance: ALICE, dir_id: 'd', drive_id: '' } })
    expect(t.docs.grantsById.size).toBe(1)
    const [grant] = await t.docs.grants()
    await t.emit(DOCS.grantCreated, { document_id: 'S', grant_id: grant!.id, source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    expect(t.stack.names(BOB)).toEqual([])
  })

  it('a drive grant whose instance or drive is unknown takes nobody away', async () => {
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    const old = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', role: 'editor' })
    await t.docs.putGrantMembers(old, [{ email: 'bob@example.net' }], '2026-11-27T10:00:00Z')
    await t.emit(DOCS.grantUpdated, { document_id: 'S', grant_id: old, source_kind: 'shared_drive', source_id: 'team', owner_instance: null, role: 'editor' })
    const lost = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'gone', owner_instance: ACME, role: 'editor' })
    await t.emit(DOCS.grantUpdated, { document_id: 'S', grant_id: lost, source_kind: 'shared_drive', source_id: 'gone', owner_instance: ACME, role: 'editor' })
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
  })

  it('C1, C2: a document created from Drive goes where its creator was, in a drive only if they write to it', async () => {
    t.docs.addDoc('C', 'Notes', { accesses: { alice: 'owner' } })
    t.stack.addDrive(ACME, { id: 'team', name: 'Équipe', rootIds: ['root'], members: [{ instance: ALICE, email: 'alice@example.net', readOnly: false, status: 'ready' }] })
    await t.emit(DOCS.documentCreated, { id: 'C', title: 'Notes', creator: 'alice', placement: { instance: ACME, dir_id: 'root' } })
    expect(t.stack.pointerOf(ACME, 'C')?.driveId).toBe('team')
    t.docs.addDoc('D', 'Refused', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.documentCreated, { id: 'D', title: 'Refused', creator: 'alice', placement: { instance: ACME, dir_id: 'elsewhere' } })
    expect(t.stack.pointerOf(ACME, 'D')).toBe(null)
    expect(t.stack.names(ALICE)).toEqual(['Refused.docs-note'])
  })

  it('T1, T2, T3: the owner trashes the document; anyone else gets the pointer back; echoes and old gestures change nothing', async () => {
    t.docs.addDoc('T', 'T', { accesses: { alice: 'owner', bob: 'reader' } })
    await t.emit(DOCS.accessCreated, access('T', 'alice'))
    await t.emit(DOCS.accessCreated, access('T', 'bob'))
    // bob trashes his pointer: it comes back (T3)
    const bobFile = t.stack.pointerOf(BOB, 'T')!
    bobFile.trashed = true
    await t.emit(DRIVE.fileTrashed, { id: bobFile.fileId, instance: BOB, name: bobFile.name, metadata: { externalId: 'T', externalRole: 'reader' }, written_by: 'drive', actor: { sub: 'bob' } })
    expect(t.stack.pointerOf(BOB, 'T')!.trashed).toBe(false)
    expect(t.docs.docs.get('T')!.deleted).toBe(false)
    // alice trashes hers: the document goes to the trash of Docs (T1)
    const aliceFile = t.stack.pointerOf(ALICE, 'T')!
    aliceFile.trashed = true
    await t.emit(DRIVE.fileTrashed, { id: aliceFile.fileId, instance: ALICE, name: aliceFile.name, metadata: { externalId: 'T', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' } })
    expect(t.docs.docs.get('T')!.deleted).toBe(true)
    await t.emit(DOCS.documentTrashed, { id: 'T' })
    expect(t.stack.pointerOf(ALICE, 'T')!.trashed).toBe(true)
    expect(t.stack.names(BOB)).toEqual([])
    // Restored from Docs (T2): the echo of the restore changes nothing
    t.docs.docs.get('T')!.deleted = false
    await t.emit(DOCS.documentRestored, { id: 'T' })
    expect(t.stack.pointerOf(ALICE, 'T')!.trashed).toBe(false)
    expect(t.stack.names(BOB)).toEqual(['T.docs-note'])
    await t.emit(DRIVE.fileRestored, { id: aliceFile.fileId, instance: ALICE, name: aliceFile.name, metadata: { externalId: 'T' }, written_by: 'docs-side-service', actor: { sub: 'alice' } })
    // An old trash gesture, delivered after the restore: the file is not in the trash, nothing happens
    await t.emit(DRIVE.fileTrashed, { id: aliceFile.fileId, instance: ALICE, name: aliceFile.name, metadata: { externalId: 'T', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' } })
    expect(t.docs.docs.get('T')!.deleted).toBe(false)
  })

  it('R2, R3: a rename in Drive changes the title for an editor, and comes back for a reader', async () => {
    t.docs.addDoc('R', 'Old', { accesses: { alice: 'owner', bob: 'reader' } })
    await t.emit(DOCS.accessCreated, access('R', 'alice'))
    await t.emit(DOCS.accessCreated, access('R', 'bob'))
    const bobFile = t.stack.pointerOf(BOB, 'R')!
    bobFile.name = 'Mine.docs-note'
    await t.emit(DRIVE.fileUpdated, { id: bobFile.fileId, instance: BOB, name: 'Mine.docs-note', metadata: { externalId: 'R', externalRole: 'reader' }, written_by: 'drive', actor: { sub: 'bob' } })
    expect(t.docs.docs.get('R')!.title).toBe('Old')
    expect(t.stack.names(BOB)).toEqual(['Old.docs-note'])
    const aliceFile = t.stack.pointerOf(ALICE, 'R')!
    aliceFile.name = 'New.docs-note'
    await t.emit(DRIVE.fileUpdated, { id: aliceFile.fileId, instance: ALICE, name: 'New.docs-note', metadata: { externalId: 'R', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' } })
    expect(t.docs.docs.get('R')!.title).toBe('New')
    await t.emit(DOCS.documentUpdated, { id: 'R', title: 'New' })
    expect(t.stack.names(BOB)).toEqual(['New.docs-note'])
    // R1: renamed in Docs, the owner's pointer follows too (Docs lists the owners apart)
    await t.emit(DOCS.documentUpdated, { id: 'R', title: 'Newer' })
    t.docs.docs.get('R')!.title = 'Newest'
    await t.emit(DOCS.documentUpdated, { id: 'R', title: 'Newest' })
    expect(t.stack.names(ALICE)).toEqual(['Newest.docs-note'])
    expect(t.stack.names(BOB)).toEqual(['Newest.docs-note'])
  })

  it('M5: a copy in Drive becomes a document of its own, once', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    const copy = { fileId: 'copy-file', externalId: 'M', name: 'M (copie).docs-note', mime: options.mime, dirId: 'd', trashed: false }
    const event = { id: 'copy-file', instance: ALICE, name: copy.name, metadata: { externalId: 'M' }, written_by: 'drive', actor: { sub: 'alice' } }
    // The copied file still carries the externalId of the source (the fake keys its files by externalId: the read is stubbed)
    t.stack.pointers = async () => new Map([[ALICE, [copy]]])
    await t.emit(DRIVE.fileCopied, event)
    const copies = () => [...t.docs.docs.keys()].filter((id) => id.startsWith('M-copy'))
    expect(copies()).toHaveLength(1)
    expect(t.stack.sent.at(-1)).toMatchObject({ op: 'ensure', fileId: 'copy-file', externalId: copies()[0], role: 'owner' })
    // Delivered again: the file now stands for the copy, nothing is duplicated
    t.stack.pointers = async () => new Map([[ALICE, [{ ...copy, externalId: copies()[0]! }]]])
    await t.emit(DRIVE.fileCopied, event)
    expect(copies()).toHaveLength(1)
  })

  it('S11: a reader moving a pointer into a drive gets it back where it was', async () => {
    t.docs.addDoc('X', 'X', { accesses: { alice: 'owner', bob: 'editor' } })
    t.stack.put(ACME, { externalId: 'X', name: 'X.docs-note', dirId: 'root', driveId: 'team' })
    const arrived = t.stack.pointerOf(ACME, 'X')!
    await t.emit(DRIVE.fileMoved, { id: arrived.fileId, instance: ACME, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'editor' }, drive_id: 'team', actor: { sub: 'bob' }, from: { id: 'old', instance: BOB, dir_id: 'bob-folder', drive_id: '' } })
    expect(t.stack.pointerOf(ACME, 'X')).toBe(null)
    expect(t.stack.pointerOf(BOB, 'X')?.dirId).toBe('bob-folder')
    expect(t.docs.grantsById.size).toBe(0)
  })

  it('U1: a new person gets the pointers of the documents shared with them', async () => {
    t.docs.addDoc('U', 'U', { accesses: { alice: 'owner' } })
    t.docs.docs.get('U')!.accesses.set('hugo', { role: 'reader', managed: false })
    await t.emit(PLATFORM.userCreated, { twakeId: 'hugo', internalEmail: 'hugo@example.net', workplaceFqdn: 'hugo.example.net' })
    expect(t.stack.names('hugo.example.net')).toEqual(['U.docs-note'])
  })

  it('K2: a newer language setting wins, an older one is ignored', async () => {
    await t.emit(PLATFORM.settingsUpdated, { timestamp: '2026-11-27T10:00:01Z', payload: { email: 'bob@example.net', language: 'de' } })
    await t.emit(PLATFORM.settingsUpdated, { timestamp: '2026-11-27T10:00:00Z', payload: { email: 'bob@example.net', language: 'fr' } })
    expect(t.docs.people.get('bob')!.language).toBe('de-de')
  })
})

describe('batches and the resynchronisation', () => {
  it('B3: a grant of more people than a batch is written in several batches', async () => {
    const t = setup(2)
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner' } })
    t.directory.groups.set('acme/rh', ['bob', 'erin', 'frank'].map((sub) => ({ email: `${sub}@example.net`, sub, workplaceFqdn: `${sub}.example.net` })))
    const grantId = t.docs.addGrant('G', { source_kind: 'group', source_id: 'rh', organization_id: 'acme', external_id: 'rh', role: 'reader' })
    await t.emit(DOCS.grantCreated, { document_id: 'G', grant_id: grantId, source_kind: 'group', source_id: 'rh', organization_id: 'acme', external_id: 'rh', role: 'reader' })
    for (const instance of [BOB, ERIN, 'frank.example.net']) expect(t.stack.names(instance)).toEqual(['G.docs-note'])
    expect(t.stack.batches).toBeGreaterThanOrEqual(2)
    expect(t.docs.calls.filter((c) => c.startsWith('entryPoints:')).length).toBe(2)
  })

  it('B7, F4: the night puts back a pointer removed by hand and takes away an extra one', async () => {
    const t = setup(2)
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    t.stack.put(BOB, { externalId: 'stale', name: 'Stale.docs-note' })
    t.stack.put(BOB, { externalId: 'other-app', name: 'Board.boards', mime: 'application/vnd.twake.boards' })
    const report = await t.resync.run()
    expect(report.failures).toBe(0)
    expect(t.stack.names(ALICE)).toEqual(['A.docs-note'])
    expect(t.stack.names(BOB)).toEqual(['A.docs-note', 'Board.boards'])
    // Nothing more to do the next night
    const sent = t.stack.sent.length
    await t.resync.run()
    expect(t.stack.sent.length).toBe(sent)
  })
})
