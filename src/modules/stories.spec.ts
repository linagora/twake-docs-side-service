import pino from 'pino'
import { beforeEach, describe, expect, it } from 'vitest'
import { FakeDirectory } from '../directory/directory.ts'
import type { Incoming } from '../events/envelope.ts'
import type { Handler } from '../events/router.ts'
import { DOCS, DRIVE, PLATFORM } from '../events/topology.ts'
import { FakeDocs } from '../product/fake.ts'
import { DocsError } from '../product/port.ts'
import { batches, FakeStack } from '../stack/commands.ts'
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
const at = (seconds: number) => new Date(Date.UTC(2026, 10, 28, 10, 0, seconds)).toISOString()

const setup = (batchSize = 200) => {
  const docs = new FakeDocs()
  const stack = new FakeStack()
  const directory = new FakeDirectory()
  const opts = { ...options, batchSize }
  const pointers = createPointers({ docs, stack, directory, options: opts, logger })
  const grants = createGrants({ docs, stack, directory, pointers, logger })
  const routes: Record<string, Handler> = {
    ...docsRoutes({ docs, pointers, grants, directory, options: opts, logger }),
    ...driveRoutes({ docs, pointers, options: opts, logger }),
    ...platformRoutes({ docs, pointers, grants, languageOverrides: {}, logger })
  }
  let n = 0
  const emit = async (type: string, payload: unknown, actor?: string) => {
    const time = new Date().toISOString()
    // The stack dates a gesture; a story that cares about the order gives its own date
    const data = type.startsWith('com.twake.drive.file.') ? { updated_at: time, mime: options.mime, by: (payload as { written_by?: string }).written_by === options.app ? undefined : 'author' in (payload as object) ? 'member' : 'owner', ...(payload as object) } : payload
    const event: Incoming = { source: 'test', id: `e${n++}`, type, payload: data, actor, time }
    await routes[type]!(event)
    return time
  }
  /** What the stack answers to the describe commands published since the last answer */
  const answer = async () => {
    for (const d of stack.described.splice(0)) {
      const state = stack.driveState(d.owner, d.sharingId)
      if (state) await emit(DRIVE.driveState, state)
    }
  }
  const resync = createResync({ docs, pointers, grants, batchSize, logger })
  for (const who of ['alice', 'bob', 'erin', 'frank']) docs.addUser(who, `${who}@example.net`)
  return { docs, stack, directory, emit, answer, resync }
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
    await t.emit(DRIVE.fileMoved, { id: t.stack.pointerOf(ACME, 'S')!.fileId, instance: ACME, name: 'S.docs-note', metadata: { externalId: 'S' }, drive_id: 'team', drive_name: 'Équipe', actor: { sub: 'alice' }, from: { id: 'x', instance: ALICE, dir_id: 'd', drive_id: '', actor: { sub: 'alice' } } })
    expect(t.docs.grantsById.size).toBe(1)
    const [grant] = await t.docs.grants()
    expect(grant!.name).toBe('Équipe')
    await t.emit(DOCS.grantCreated, { document_id: 'S', grant_id: grant!.id, source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.answer()
    expect(t.stack.names(BOB)).toEqual([])
    // The night does not give it back
    await t.resync.run()
    expect(t.stack.names(BOB)).toEqual([])
  })

  describe('a pointer the service writes in a drive', () => {
    /** The echo of every pointer of a document the service wrote in a drive */
    const echo = async (instance: string, docId: string) => {
      for (const p of [...(t.stack.files.get(instance)?.values() ?? [])].filter((f) => f.externalId === docId && f.driveId))
        await t.emit(DRIVE.fileCreated, { id: p.fileId, instance, name: p.name, metadata: { externalId: docId }, drive_id: p.driveId, drive_name: 'Other', written_by: options.app })
    }
    const refused = (seconds = 0) => ({
      id: 'fr', instance: BOB, name: 'M.docs-note', metadata: { externalId: 'M', externalRole: 'reader' }, author: { instance: BOB, email: 'bob@example.net' }, drive_id: '',
      from: { id: 'fo', instance: ACME, dir_id: 'other-root', drive_id: 'other' }, written_by: 'drive', updated_at: at(seconds)
    })
    beforeEach(() => {
      t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
      t.stack.addDrive(ACME, { id: 'other', name: 'Other', rootIds: ['other-root'], members: [{ instance: BOB, email: 'bob@example.net', readOnly: false, status: 'ready' }, { instance: ERIN, email: 'erin@example.net', readOnly: false, status: 'ready' }] })
    })
    it.each([['knows nothing of it', null], ['only reads it', 'reader' as const]])('does not go back into a drive without a grant when the one who moved it %s', async (_, role) => {
      if (role) t.docs.docs.get('M')!.accesses.set('bob', { role, managed: false })
      t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'fr' })
      await t.emit(DRIVE.fileMoved, refused())
      await echo(ACME, 'M')
      await t.answer()
      expect(t.docs.grantsById.size).toBe(0)
      expect([t.docs.roleOf('M', 'bob'), t.docs.roleOf('M', 'erin')]).toEqual([role, null])
      expect(t.stack.names(ACME)).toEqual([])
      // A reader keeps her pointer, in her Drive
      expect(t.stack.names(BOB)).toEqual(role ? ['M.docs-note'] : [])
    })

    it('goes back into the drive that holds it', async () => {
      t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'other', owner_instance: ACME, role: 'editor' })
      await t.emit(DRIVE.fileMoved, refused())
      expect(t.stack.names(ACME)).toEqual(['M.docs-note'])
    })
  })

  // S2: a grant born of a move may have its members already, and then no state reports it
  it('a move into a drive takes at once the personal pointer of a member who sees the document there', async () => {
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner', bob: 'editor' } })
    t.stack.put(BOB, { externalId: 'S', name: 'S.docs-note' })
    const bob = { member: `https://${BOB}`, email: 'bob@example.net', read_only: false, status: 'ready' }

    await t.emit(DRIVE.fileMoved, { id: 'x-in', instance: ACME, name: 'S.docs-note', metadata: { externalId: 'S', externalRole: 'owner' }, drive_id: 'team', drive_name: 'Team', actor: { sub: 'alice' }, from: { id: 'x-old', instance: ALICE, dir_id: 'docs', drive_id: '', actor: { sub: 'alice' } }, updated_at: at(1), drive_members_at: at(1), drive_members: [bob] })
    expect(t.stack.names(BOB)).toEqual([])

    const sent = t.stack.sent.length
    await t.emit(DRIVE.driveState, { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], at: at(6), members: [bob] })
    expect(t.stack.sent.slice(sent)).toEqual([])
  })

  // A member invited by their Twake address alone is followed by their instance
  describe('a drive member without e-mail', () => {
    const invited = { sharing_id: 'team', owner: true, drive: true, member: `https://${BOB}`, read_only: false, status: 'ready' }
    beforeEach(() => {
      t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
      t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    })

    it('gets the access when added, and loses it when removed', async () => {
      await t.emit(DRIVE.memberAdded, invited)
      expect(t.docs.roleOf('S', 'bob')).toBe('editor')

      await t.emit(DRIVE.memberRemoved, { ...invited, status: 'revoked' })
      expect(t.docs.roleOf('S', 'bob')).toBeNull()
    })

    it('is part of the full list of the drive, and their pointer follows', async () => {
      const member = { member: `https://${BOB}`, read_only: false, status: 'ready' }
      const state = { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], members: [member] }

      await t.emit(DRIVE.driveState, { ...state, at: at(1) })
      expect(t.docs.roleOf('S', 'bob')).toBe('editor')
      // A pointer left from before the drive showed them the document: a state that reports the document takes it,
      // found by the instance, even when the change is another member's
      t.stack.put(BOB, { externalId: 'S', name: 'S.docs-note' })
      const calls = t.docs.calls.length
      await t.emit(DRIVE.driveState, { ...state, at: at(2), members: [member, { ...member, member: `https://${ERIN}` }] })
      expect(t.stack.names(BOB)).toEqual([])
      // Erin, reported by Docs under her account, is not read a second time by her instance
      const reads = t.docs.calls.slice(calls).filter((c) => c.startsWith('entryPoints:'))
      expect(reads).toEqual(['entryPoints:erin,bob.example.net@S', 'entryPoints:erin,bob.example.net@S'])

      await t.emit(DRIVE.driveState, { ...state, at: at(3), members: [] })
      expect(t.docs.roleOf('S', 'bob')).toBeNull()
    })
  })

  it('the first grant of a drive asks the stack for its members, and the answer gives them their access', async () => {
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.stack.addDrive(ACME, {
      id: 'team',
      name: 'Équipe',
      rootIds: ['root'],
      members: [
        { instance: BOB, email: 'Bob@example.net', readOnly: false, status: 'ready' },
        { instance: ERIN, email: 'erin@example.net', readOnly: true, status: 'ready' },
        { instance: 'frank.example.net', email: 'frank@example.net', readOnly: false, status: 'pending' }
      ]
    })
    const grantId = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.emit(DOCS.grantCreated, { document_id: 'S', grant_id: grantId, source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    expect(t.stack.described).toEqual([{ owner: ACME, sharingId: 'team' }])
    expect(t.docs.roleOf('S', 'bob')).toBe(null)
    await t.answer()
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
    expect(t.docs.roleOf('S', 'erin')).toBe('reader')
    expect(t.docs.roleOf('S', 'frank')).toBe(null)
    // They see the document in the drive: no pointer of their own
    expect(t.stack.names(BOB)).toEqual([])
    expect(t.stack.names(ERIN)).toEqual([])

    // An access removed outside the grants: the same state again changes nothing, the night gives it back
    t.docs.docs.get('S')!.accesses.delete('bob')
    await t.emit(DOCS.grantCreated, { document_id: 'S', grant_id: grantId, source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.answer()
    expect(t.docs.roleOf('S', 'bob')).toBe(null)
    expect(await t.resync.run()).toMatchObject({ failures: 0, restored: 1 })
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
  })

  it('the owner of a drive is a member of it: a document a member made there keeps its pointer in the drive, and she gets no second one', async () => {
    // B2C: alice owns the drive "Famille", bob created X in it
    t.docs.addDoc('X', 'X', { accesses: { bob: 'owner' } })
    t.stack.addDrive(ALICE, {
      id: 'family',
      name: 'Famille',
      rootIds: ['root'],
      members: [
        { instance: ALICE, email: 'alice@example.net', readOnly: false, status: 'owner' },
        { instance: BOB, email: 'bob@example.net', readOnly: false, status: 'ready' }
      ]
    })
    const pointer = t.stack.put(ALICE, { externalId: 'X', name: 'X.docs-note', dirId: 'root', driveId: 'family', role: 'editor' })
    const grantId = t.docs.addGrant('X', { source_kind: 'shared_drive', source_id: 'family', owner_instance: ALICE, role: 'editor' })
    await t.emit(DOCS.grantCreated, { document_id: 'X', grant_id: grantId, source_kind: 'shared_drive', source_id: 'family', owner_instance: ALICE, role: 'editor' })
    await t.answer()
    expect(t.docs.grantsById.get(grantId)!.members.get('alice@example.net')).toMatchObject({ removed: false })
    expect(t.stack.files.get(ALICE)!.size).toBe(1)

    // bob shares X with alice, then takes her access back: the pointer of the drive stays, and none is made for her
    t.docs.docs.get('X')!.accesses.set('alice', { role: 'reader', managed: false })
    await t.emit(DOCS.accessCreated, access('X', 'alice'))
    expect(t.stack.files.get(ALICE)!.size).toBe(1)
    t.docs.docs.get('X')!.accesses.delete('alice')
    await t.emit(DOCS.accessDeleted, access('X', 'alice'))
    await t.resync.run()
    expect(t.stack.files.get(ALICE)!.get(pointer.fileId)).toMatchObject({ name: 'X.docs-note', role: 'editor', driveId: 'family' })
    expect(t.stack.files.get(ALICE)!.size).toBe(1)

    // What Docs says about the document reaches the pointer of the drive, as a command on the drive
    t.docs.docs.get('X')!.title = 'Renamed'
    await t.emit(DOCS.documentUpdated, { id: 'X', title: 'Renamed' })
    await t.emit(DOCS.documentTrashed, { id: 'X' })
    expect(t.stack.files.get(ALICE)!.get(pointer.fileId)).toMatchObject({ name: 'Renamed.docs-note', trashed: true })
    const driveCommands = t.stack.sent.filter((it) => it.op !== 'sync' && it.instance === ALICE && (it.op === 'trash' || it.onlyIfExists))
    expect(driveCommands.length).toBeGreaterThan(0)
    expect(driveCommands.every((it) => it.op !== 'sync' && it.scope === 'drive')).toBe(true)
  })

  it('a folder moved out of a drive gives one move per pointer, with no actor, and each document loses the grant', async () => {
    for (const doc of ['H1', 'H2']) {
      t.docs.addDoc(doc, doc, { accesses: { alice: 'owner' } })
      t.docs.addGrant(doc, { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    }
    for (const doc of ['H1', 'H2']) {
      await t.emit(DRIVE.fileMoved, { id: `file-${doc}`, instance: ACME, name: `${doc}.docs-note`, metadata: { externalId: doc }, from: { id: `file-${doc}`, instance: ACME, dir_id: 'rh', drive_id: 'team' } })
    }
    expect(t.docs.grantsById.size).toBe(0)
  })

  it('the night asks once for a drive holding several documents', async () => {
    t.docs.addDoc('S1', 'S1', { accesses: { alice: 'owner' } })
    t.docs.addDoc('S2', 'S2', { accesses: { alice: 'owner' } })
    for (const doc of ['S1', 'S2']) t.docs.addGrant(doc, { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.resync.run()
    expect(t.stack.described).toEqual([{ owner: ACME, sharingId: 'team' }])
  })

  it('a drive grant whose instance or drive is unknown takes nobody away', async () => {
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    const old = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', role: 'editor' })
    await t.docs.putGrantMembers(old, [{ email: 'bob@example.net' }], '2026-11-27T10:00:00Z')
    await t.emit(DOCS.grantUpdated, { document_id: 'S', grant_id: old, source_kind: 'shared_drive', source_id: 'team', owner_instance: null, role: 'editor' })
    const lost = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'gone', owner_instance: ACME, role: 'editor' })
    await t.emit(DOCS.grantUpdated, { document_id: 'S', grant_id: lost, source_kind: 'shared_drive', source_id: 'gone', owner_instance: ACME, role: 'editor' })
    expect(t.stack.described).toEqual([{ owner: ACME, sharingId: 'gone' }])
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
    const trash = { id: aliceFile.fileId, instance: ALICE, name: aliceFile.name, metadata: { externalId: 'T', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: at(2) }
    await t.emit(DRIVE.fileTrashed, trash)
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
    // The restore in Docs dated the trash; the same trash gesture delivered again is older: nothing happens
    t.docs.gestures.set('T', { trash: at(3) })
    await t.emit(DRIVE.fileTrashed, trash)
    expect(t.docs.docs.get('T')!.deleted).toBe(false)
  })

  it('T1, T2: a trash delivered after the restore that follows it changes nothing, in either order', async () => {
    for (const doc of ['T1', 'T2']) t.docs.addDoc(doc, doc, { accesses: { alice: 'owner' } })
    const gesture = (type: string, doc: string, seconds: number) =>
      t.emit(type, { id: `file-${doc}`, instance: ALICE, name: `${doc}.docs-note`, metadata: { externalId: doc, externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: at(seconds) })
    // In order, then the trash again, late
    await gesture(DRIVE.fileTrashed, 'T1', 1)
    expect(t.docs.docs.get('T1')!.deleted).toBe(true)
    await gesture(DRIVE.fileRestored, 'T1', 2)
    expect(t.docs.docs.get('T1')!.deleted).toBe(false)
    await gesture(DRIVE.fileTrashed, 'T1', 1)
    expect(t.docs.docs.get('T1')!.deleted).toBe(false)
    // The restore first: it is kept, and the older trash is refused
    await gesture(DRIVE.fileRestored, 'T2', 2)
    await gesture(DRIVE.fileTrashed, 'T2', 1)
    expect(t.docs.docs.get('T2')!.deleted).toBe(false)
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

  it('R2: a rename delivered after a newer title, from Drive or from Docs, changes nothing', async () => {
    t.docs.addDoc('R', 'Old', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.accessCreated, access('R', 'alice'))
    const file = t.stack.pointerOf(ALICE, 'R')!
    const rename = (title: string, seconds: number) =>
      t.emit(DRIVE.fileUpdated, { id: file.fileId, instance: ALICE, name: `${title}.docs-note`, metadata: { externalId: 'R', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: at(seconds) })
    await rename('New', 2)
    expect(t.docs.docs.get('R')!.title).toBe('New')
    await rename('Older', 1)
    expect(t.docs.docs.get('R')!.title).toBe('New')
    // A title set in Docs after that: its date is kept as well
    t.docs.docs.get('R')!.title = 'From Docs'
    t.docs.gestures.set('R', { title: at(5) })
    await rename('Newer in Drive', 4)
    expect(t.docs.docs.get('R')!.title).toBe('From Docs')
  })

  it('M5: a copy in Drive becomes a document of its own, once', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    const original = t.stack.put(ALICE, { externalId: 'M', name: 'M.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'M (copie).docs-note')
    const event = { id: copy.fileId, instance: ALICE, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, written_by: 'drive', actor: { sub: 'alice' } }
    await t.emit(DRIVE.fileCopied, event)
    const copies = () => [...t.docs.docs.keys()].filter((id) => id.startsWith('M-copy'))
    expect(copies()).toHaveLength(1)
    expect(t.docs.docs.get(copies()[0]!)!.title).toBe('M (copie)')
    expect(t.stack.sent.at(-1)).toMatchObject({ op: 'ensure', fileId: copy.fileId, externalId: copies()[0], role: 'owner', onlyIfExists: true })
    // Side by side: the original still stands for its document, the copy for its own, and its mark is gone
    expect(t.stack.pointerOf(ALICE, 'M')!.fileId).toBe(original.fileId)
    expect(t.stack.pointerOf(ALICE, copies()[0]!)).toMatchObject({ fileId: copy.fileId, name: 'M (copie).docs-note' })
    expect(t.stack.files.get(ALICE)!.get(copy.fileId)!.copyOf).toBeUndefined()
    // Delivered again: the key finds the copy, nothing is duplicated
    await t.emit(DRIVE.fileCopied, event)
    expect(copies()).toHaveLength(1)
    expect(t.docs.copies.size).toBe(1)
  })

  it('M5: a full sync read before Docs made the copy leaves the file of the copy where it is', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    const original = t.stack.put(ALICE, { externalId: 'M', name: 'M.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'M (copie).docs-note')
    await t.emit(DRIVE.fileCopied, { id: copy.fileId, instance: ALICE, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: at(4) })
    const copyId = [...t.docs.docs.keys()].find((id) => id.startsWith('M-copy'))!
    await t.stack.send([{ op: 'sync', instance: ALICE, scope: 'personal', wanted: [{ externalId: 'M', name: 'M.docs-note', role: 'owner', trashed: false }], asOf: at(5) }])
    expect(t.stack.pointerOf(ALICE, copyId)).toMatchObject({ fileId: copy.fileId })
  })

  it('M5: a copy handled a second time keeps the name it took since the first', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    const original = t.stack.put(ALICE, { externalId: 'M', name: 'M.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'M (copie).docs-note')
    const copied = { id: copy.fileId, instance: ALICE, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: at(4) }
    await t.emit(DRIVE.fileCopied, copied)
    const copyId = [...t.docs.docs.keys()].find((id) => id.startsWith('M-copy'))!
    // The stack dates the name it takes
    Object.assign(t.stack.files.get(ALICE)!.get(copy.fileId)!, { name: 'Budget.docs-note', asOf: new Date().toISOString() })
    await t.emit(DRIVE.fileUpdated, { id: copy.fileId, instance: ALICE, name: 'Budget.docs-note', metadata: { externalId: copyId }, actor: { sub: 'alice' } })
    expect(t.docs.docs.get(copyId)!.title).toBe('Budget')

    await t.emit(DRIVE.fileCopied, copied)

    expect(t.stack.pointerOf(ALICE, copyId)!.name).toBe('Budget.docs-note')
  })

  it('a copy moved into a drive of another instance keeps its new name when the move is handled a second time', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    t.stack.addDrive(ACME, { id: 'team', name: 'Team', rootIds: ['root'], members: [] })
    const original = t.stack.put(ALICE, { externalId: 'M', name: 'M.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'M (copie).docs-note')
    t.stack.files.get(ALICE)!.delete(copy.fileId)
    const arrived = t.stack.put(ACME, { externalId: 'M', name: copy.name, copyOf: original.fileId, dirId: 'root', driveId: 'team' })
    const moved = { id: arrived.fileId, instance: ACME, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, written_by: 'drive', actor: { sub: 'alice' }, drive_id: 'team', drive_name: 'Team', updated_at: at(1), from: { id: copy.fileId, instance: ALICE, dir_id: 'docs', drive_id: '', actor: { sub: 'alice' } } }
    await t.emit(DRIVE.fileMoved, moved)
    const copyId = [...t.docs.docs.keys()].find((id) => id.startsWith('M-copy'))!
    t.docs.docs.get(copyId)!.title = 'Budget'
    Object.assign(t.stack.files.get(ACME)!.get(arrived.fileId)!, { name: 'Budget.docs-note', asOf: new Date().toISOString() })

    await t.emit(DRIVE.fileMoved, moved)

    expect(t.stack.files.get(ACME)!.get(arrived.fileId)!.name).toBe('Budget.docs-note')
  })

  it('a copy moved to another instance before file.copied is one document, one pointer, on the instance it arrived in', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    const original = t.stack.put(ALICE, { externalId: 'M', name: 'M.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'M (copie).docs-note')
    // The stack moved it: another file, on the other instance, with the metadata it had
    t.stack.files.get(ALICE)!.delete(copy.fileId)
    const arrived = t.stack.put(ACME, { externalId: 'M', name: copy.name, copyOf: original.fileId, dirId: 'root' })
    const base = { name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, written_by: 'drive', actor: { sub: 'alice' } }
    await t.emit(DRIVE.fileMoved, { ...base, id: arrived.fileId, instance: ACME, from: { id: copy.fileId, instance: ALICE, dir_id: 'docs', drive_id: '', actor: { sub: 'alice' } } })
    await t.emit(DRIVE.fileCopied, { ...base, id: copy.fileId, instance: ALICE })
    const copies = [...t.docs.docs.keys()].filter((id) => id.startsWith('M-copy'))
    expect(copies).toHaveLength(1)
    expect(t.stack.pointerOf(ACME, copies[0]!)).toMatchObject({ fileId: arrived.fileId })
    expect(t.stack.pointerOf(ALICE, copies[0]!)).toBe(null)
    expect(t.stack.pointerOf(ALICE, 'M')!.fileId).toBe(original.fileId)
    expect(t.stack.names(ALICE)).toEqual(['M.docs-note'])
  })

  it('a copy moved into a drive of another instance before file.copied keeps no personal role there', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    t.stack.addDrive(ACME, { id: 'team', name: 'Team', rootIds: ['root'], members: [] })
    const original = t.stack.put(ALICE, { externalId: 'M', name: 'M.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'M (copie).docs-note')
    t.stack.files.get(ALICE)!.delete(copy.fileId)
    const arrived = t.stack.put(ACME, { externalId: 'M', name: copy.name, copyOf: original.fileId, dirId: 'root', driveId: 'team', role: 'owner' })
    await t.emit(DRIVE.fileMoved, { id: arrived.fileId, instance: ACME, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId, externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' }, drive_id: 'team', drive_name: 'Team', updated_at: at(1), from: { id: copy.fileId, instance: ALICE, dir_id: 'docs', drive_id: '', actor: { sub: 'alice' } } })
    expect(t.stack.files.get(ACME)!.get(arrived.fileId)).toMatchObject({ externalId: expect.stringMatching(/^M-copy/), role: undefined })
  })

  it('a copy made on an organization instance is made for an owner of the source, in the drive', async () => {
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    t.stack.addDrive(ACME, { id: 'team', name: 'Équipe', rootIds: ['root'], members: [] })
    const original = t.stack.put(ACME, { externalId: 'M', name: 'M.docs-note', role: 'editor', dirId: 'root', driveId: 'team' })
    const copy = t.stack.copyFile(ACME, original.fileId, 'M (copie).docs-note')
    await t.emit(DRIVE.fileCopied, { id: copy.fileId, instance: ACME, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, drive_id: 'team', drive_name: 'Équipe', written_by: 'drive' })
    const copies = [...t.docs.docs.keys()].filter((id) => id.startsWith('M-copy'))
    expect(copies).toHaveLength(1)
    expect(t.docs.roleOf(copies[0]!, 'alice')).toBe('owner')
    expect(t.stack.pointerOf(ACME, copies[0]!)).toMatchObject({ fileId: copy.fileId })
    expect([...t.docs.grantsById.values()].filter((g) => g.document_id === copies[0] && g.source_id === 'team')).toHaveLength(1)
    // The original is intact: its title, its pointer, its one grant
    expect(t.docs.docs.get('M')!.title).toBe('M')
    expect(t.stack.pointerOf(ACME, 'M')!.fileId).toBe(original.fileId)
    expect([...t.docs.grantsById.values()].filter((g) => g.document_id === 'M')).toHaveLength(1)
  })

  it('a copy of a document nobody owns is removed, it would open the original', async () => {
    t.docs.addDoc('M', 'M')
    t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    const original = t.stack.put(ACME, { externalId: 'M', name: 'M.docs-note' })
    const copy = t.stack.copyFile(ACME, original.fileId, 'M (copie).docs-note')
    await t.emit(DRIVE.fileCopied, { id: copy.fileId, instance: ACME, name: copy.name, metadata: { externalId: 'M', externalCopyOf: original.fileId }, drive_id: 'team', written_by: 'drive' })
    expect(t.stack.files.get(ACME)!.has(copy.fileId)).toBe(false)
    expect(t.stack.files.get(ACME)!.has(original.fileId)).toBe(true)
    expect([...t.docs.docs.keys()].filter((id) => id.startsWith('M-copy'))).toHaveLength(0)
  })

  it('a copy of a document that is gone goes to the trash, it would open nothing', async () => {
    const original = t.stack.put(ALICE, { externalId: 'GONE', name: 'G.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'G (copie).docs-note')
    await t.emit(DRIVE.fileCopied, { id: copy.fileId, instance: ALICE, name: copy.name, metadata: { externalId: 'GONE', externalCopyOf: original.fileId }, written_by: 'drive', actor: { sub: 'alice' } })
    expect(t.stack.files.get(ALICE)!.get(copy.fileId)!.trashed).toBe(true)
    expect(t.stack.files.get(ALICE)!.get(original.fileId)!.trashed).toBe(false)
    expect(t.docs.copies.size).toBe(0)
  })

  it('the sync ignores a copy not taken in yet: neither kept nor removed', async () => {
    const t = setup()
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    const original = t.stack.put(ALICE, { externalId: 'A', name: 'A.docs-note', role: 'owner' })
    const copy = t.stack.copyFile(ALICE, original.fileId, 'A (copie).docs-note')
    await t.resync.run()
    expect(t.stack.files.get(ALICE)!.get(original.fileId)).toBeDefined()
    expect(t.stack.files.get(ALICE)!.get(copy.fileId)).toMatchObject({ copyOf: original.fileId, name: 'A (copie).docs-note' })
  })

  it('two gestures delivered at once, in either order, end with the later one', async () => {
    for (const doc of ['K1', 'K2', 'K3']) t.docs.addDoc(doc, 'Zero', { accesses: { alice: 'owner' } })
    const gesture = (type: string, doc: string, seconds: number, name = `${doc}.docs-note`) =>
      t.emit(type, { id: `file-${doc}`, instance: ALICE, name, metadata: { externalId: doc, externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: at(seconds) })
    // A trash, then the undo two seconds later
    await Promise.all([gesture(DRIVE.fileTrashed, 'K1', 0), gesture(DRIVE.fileRestored, 'K1', 2)])
    expect(t.docs.docs.get('K1')!.deleted).toBe(false)
    await Promise.all([gesture(DRIVE.fileRestored, 'K2', 2), gesture(DRIVE.fileTrashed, 'K2', 0)])
    expect(t.docs.docs.get('K2')!.deleted).toBe(false)
    // Two renames
    await Promise.all([gesture(DRIVE.fileUpdated, 'K3', 1, 'One.docs-note'), gesture(DRIVE.fileUpdated, 'K3', 2, 'Two.docs-note')])
    expect(t.docs.docs.get('K3')!.title).toBe('Two')
    t.docs.docs.get('K3')!.title = 'Zero'
    await Promise.all([gesture(DRIVE.fileUpdated, 'K3', 4, 'Four.docs-note'), gesture(DRIVE.fileUpdated, 'K3', 3, 'Three.docs-note')])
    expect(t.docs.docs.get('K3')!.title).toBe('Four')
  })

  it('two replicas: a move into a drive and the move out, one on each, leave no grant, in either order', async () => {
    const other = driveRoutes({ docs: t.docs, pointers: createPointers({ docs: t.docs, stack: t.stack, directory: t.directory, options, logger }), options, logger })
    const move = (doc: string, extra: object, seconds: number) => ({
      id: `file-${doc}`,
      instance: ALICE,
      name: `${doc}.docs-note`,
      metadata: { externalId: doc, externalRole: 'owner' },
      actor: { sub: 'alice' },
      by: 'owner',
      updated_at: at(seconds),
      ...extra
    })
    const into = (doc: string) => move(doc, { instance: ACME, drive_id: 'team', drive_name: 'Équipe', from: { id: 'old', instance: ALICE, dir_id: 'docs', drive_id: '', actor: { sub: 'alice' } } }, 1)
    const out = (doc: string) => move(doc, { actor: undefined, by: 'member', author: { instance: ALICE, email: 'alice@example.net' }, from: { id: `file-${doc}`, instance: ACME, dir_id: 'root', drive_id: 'team' } }, 2)
    const deliver = (type: string, payload: object) => other[type]!({ source: 'test', id: 'r', type, payload, time: at(9) })
    for (const doc of ['Y1', 'Y2']) t.docs.addDoc(doc, doc, { accesses: { alice: 'owner' } })
    await Promise.all([t.emit(DRIVE.fileMoved, into('Y1')), deliver(DRIVE.fileMoved, out('Y1'))])
    expect(t.docs.grantsById.size).toBe(0)
    await Promise.all([deliver(DRIVE.fileMoved, out('Y2')), t.emit(DRIVE.fileMoved, into('Y2'))])
    expect(t.docs.grantsById.size).toBe(0)
  })

  it('the corrections of a gesture and the pointer of a copy are dated now', async () => {
    t.docs.addDoc('X', 'X', { accesses: { alice: 'owner', bob: 'editor' } })
    t.docs.addDoc('Z', 'Z', { accesses: { alice: 'owner', bob: 'reader' } })
    // A refused move goes back, a refused trash is restored, a rename refused comes back, a copy is ensured
    await t.emit(DRIVE.fileMoved, { id: 'x1', instance: ACME, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'editor' }, drive_id: 'team', actor: { sub: 'bob' }, from: { id: 'old', instance: BOB, dir_id: 'bob-folder', drive_id: '', actor: { sub: 'bob' } }, updated_at: at(1) })
    await t.emit(DRIVE.fileTrashed, { id: 'x2', instance: BOB, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'editor' }, actor: { sub: 'bob' }, updated_at: at(2) })
    await t.emit(DRIVE.fileUpdated, { id: 'z1', instance: BOB, name: 'Mine.docs-note', metadata: { externalId: 'Z', externalRole: 'reader' }, actor: { sub: 'bob' }, updated_at: at(3) })
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ALICE, name: 'Z (copie).docs-note', metadata: { externalId: 'Z' }, actor: { sub: 'alice' }, updated_at: at(4) })
    const dates = t.stack.sent.map((it) => it.asOf)
    expect(dates).toHaveLength(5)
    expect(dates.every((date) => date > at(4))).toBe(true)
  })

  it('a gesture of the stack without a date takes the time of the event', async () => {
    t.docs.addDoc('N', 'N', { accesses: { alice: 'owner' } })
    const time = await t.emit(DRIVE.fileTrashed, { id: 'file-N', instance: ALICE, name: 'N.docs-note', metadata: { externalId: 'N', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' }, updated_at: undefined })
    expect(t.docs.docs.get('N')!.deleted).toBe(true)
    expect(t.docs.gestures.get('N')?.trash).toBe(time)
  })

  it('a gesture on a copy not yet processed aims at the copy, and the copy event then makes no second document', async () => {
    t.docs.addDoc('M', 'Plan', { accesses: { alice: 'owner' } })
    t.docs.addDoc('N', 'Plan', { accesses: { alice: 'owner' } })
    const files = new Map(['M', 'N'].map((doc) => {
      const original = t.stack.put(ALICE, { externalId: doc, name: `${doc}.docs-note`, role: 'owner' })
      return [doc, t.stack.copyFile(ALICE, original.fileId, `${doc} (copie).docs-note`)] as const
    }))
    const file = (doc: string, name: string) => ({ id: files.get(doc)!.fileId, instance: ALICE, name: `${name}.docs-note`, metadata: { externalId: doc, externalCopyOf: 'source', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' } })
    const copies = (doc: string) => [...t.docs.docs.keys()].filter((id) => id.startsWith(`${doc}-copy`))
    // Renamed before file.copied: the copy takes the name, the original keeps its title
    await t.emit(DRIVE.fileUpdated, file('M', 'Plan v2'))
    expect(t.docs.docs.get('M')!.title).toBe('Plan')
    expect(copies('M')).toHaveLength(1)
    expect(t.docs.docs.get(copies('M')[0]!)!.title).toBe('Plan v2')
    expect(t.stack.sent.at(-1)).toMatchObject({ op: 'ensure', fileId: files.get('M')!.fileId, externalId: copies('M')[0], role: 'owner' })
    expect(t.stack.pointerOf(ALICE, 'M')!.name).toBe('M.docs-note')
    // Trashed before file.copied: the copy goes to the trash of Docs, not the original
    await t.emit(DRIVE.fileTrashed, file('N', 'Plan'))
    expect(t.docs.docs.get('N')!.deleted).toBe(false)
    expect(t.docs.docs.get(copies('N')[0]!)!.deleted).toBe(true)
    // file.copied comes after: the same copy
    await t.emit(DRIVE.fileCopied, file('M', 'Plan v2'))
    await t.emit(DRIVE.fileCopied, file('N', 'Plan'))
    expect(copies('M')).toHaveLength(1)
    expect(copies('N')).toHaveLength(1)
  })

  it('the commands that put the state of Docs back are dated now, so a write of the service in between does not hold them back', async () => {
    t.docs.addDoc('X', 'X', { accesses: { alice: 'owner', bob: 'editor' } })
    // A pointer in a drive, put in the trash by an editor at t0; the service wrote it at t0+1 without lifting the trash
    t.stack.addDrive(ACME, { id: 'team', name: 'Équipe', rootIds: ['root'], members: [] })
    const pointer = t.stack.put(ACME, { externalId: 'X', name: 'X.docs-note', dirId: 'root', driveId: 'team', trashed: true, asOf: at(0) })
    await t.stack.send([{ op: 'ensure', instance: ACME, externalId: 'X', name: 'X.docs-note', onlyIfExists: true, asOf: at(1) }])
    await t.emit(DRIVE.fileTrashed, { id: pointer.fileId, instance: ACME, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'editor' }, written_by: 'drive', actor: { sub: 'bob' }, updated_at: at(0) })
    expect(t.stack.pointerOf(ACME, 'X')!.trashed).toBe(false)
  })

  it('S*: a move delivered after a newer one changes nothing', async () => {
    t.docs.addDoc('X', 'X', { accesses: { alice: 'owner' } })
    const into = { id: 'x-in', instance: ACME, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'owner' }, drive_id: 'team', drive_name: 'Équipe', actor: { sub: 'alice' }, from: { id: 'x-old', instance: ALICE, dir_id: 'docs', drive_id: '', actor: { sub: 'alice' } }, updated_at: at(1) }
    const out = { id: 'x-out', instance: ALICE, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'owner' }, author: { instance: ALICE, email: 'alice@example.net' }, from: { id: 'x-in', instance: ACME, dir_id: 'root', drive_id: 'team' }, updated_at: at(2) }
    await t.emit(DRIVE.fileMoved, into)
    expect(t.docs.grantsById.size).toBe(1)
    await t.emit(DRIVE.fileMoved, out)
    expect(t.docs.grantsById.size).toBe(0)
    // The first move again, late: the grant of the drive left does not come back
    await t.emit(DRIVE.fileMoved, into)
    expect(t.docs.grantsById.size).toBe(0)
  })

  // MOV-22: the members of the drive entered come with the move, Docs gives them the document at once
  describe('a move between two drives', () => {
    const setupMove = async () => {
      for (const p of ['frank', 'gina', 'erin']) t.docs.addUser(p, `${p}@example.net`)
      t.docs.addDoc('X', 'X', { accesses: { alice: 'owner' } })
      const team = t.docs.addGrant('X', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
      await t.docs.putGrantMembers(team, [{ email: 'frank@example.net' }, { email: 'gina@example.net' }], at(0))
      expect(t.docs.roleOf('X', 'frank')).toBe('editor')
    }
    const move = (extra: object) => ({ id: 'x', instance: ACME, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'owner' }, drive_id: 'projet', drive_name: 'Projet', author: { instance: ALICE, email: 'alice@example.net' }, from: { id: 'x', instance: ACME, dir_id: 'root', drive_id: 'team' }, updated_at: at(2), ...extra })

    it('gives the document to the members of the drive entered at once', async () => {
      await setupMove()
      await t.emit(DRIVE.fileMoved, move({
        drive_members_at: at(1),
        drive_members: [
          { member: 'https://frank.example.net', email: 'frank@example.net', read_only: false, status: 'ready' },
          { member: 'https://erin.example.net', email: 'erin@example.net', read_only: true, status: 'ready' },
          { email: 'pending@example.net', status: 'mail-not-sent' }
        ]
      }))
      expect(t.docs.roleOf('X', 'frank')).toBe('editor')
      expect(t.docs.roleOf('X', 'erin')).toBe('reader')
      expect(t.docs.roleOf('X', 'gina')).toBe(null)
    })

    it('without the members, as a stack of before sends it, waits for the state of the drive', async () => {
      await setupMove()
      await t.emit(DRIVE.fileMoved, move({}))
      expect(t.docs.roleOf('X', 'erin')).toBe(null)
      expect([...t.docs.grantsById.values()].map((g) => g.source_id)).toEqual(['projet'])
    })

    it('a malformed list of members is left out, the move is not', async () => {
      await setupMove()
      await t.emit(DRIVE.fileMoved, move({ drive_members_at: at(1), drive_members: [{ email: 'erin@example.net', status: 'ready' }] }))
      expect([...t.docs.grantsById.values()].map((g) => g.source_id)).toEqual(['projet'])
      expect(t.docs.roleOf('X', 'erin')).toBe(null)
    })

    it('a list older than the one the grant entered has changes nothing', async () => {
      await setupMove()
      const projet = t.docs.addGrant('X', { source_kind: 'shared_drive', source_id: 'projet', owner_instance: ACME, role: 'editor' })
      await t.docs.putGrantMembers(projet, [{ email: 'frank@example.net' }], at(5))
      await t.emit(DRIVE.fileMoved, move({ drive_members_at: at(1), drive_members: [{ member: 'https://erin.example.net', email: 'erin@example.net', status: 'ready' }] }))
      expect(t.docs.roleOf('X', 'erin')).toBe(null)
      expect(t.docs.roleOf('X', 'frank')).toBe('editor')
    })
  })

  it('gestures delivered after a pause of the service, in the reverse order, end where they would have in order', async () => {
    t.docs.addDoc('P', 'Zero', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.accessCreated, access('P', 'alice'))
    const file = t.stack.pointerOf(ALICE, 'P')!
    const base = { id: file.fileId, instance: ALICE, metadata: { externalId: 'P', externalRole: 'owner' }, written_by: 'drive', actor: { sub: 'alice' } }
    const gestures = [
      [DRIVE.fileUpdated, { ...base, name: 'One.docs-note', updated_at: at(1) }],
      [DRIVE.fileTrashed, { ...base, name: 'One.docs-note', updated_at: at(2) }],
      [DRIVE.fileRestored, { ...base, name: 'One.docs-note', updated_at: at(3) }],
      [DRIVE.fileUpdated, { ...base, name: 'Two.docs-note', updated_at: at(4) }]
    ] as const
    for (const [type, payload] of [...gestures].reverse()) await t.emit(type, payload)
    expect(t.docs.docs.get('P')!.title).toBe('Two')
    expect(t.docs.docs.get('P')!.deleted).toBe(false)
  })

  it('S11: a reader moving a pointer into a drive gets it back where it was', async () => {
    t.docs.addDoc('X', 'X', { accesses: { alice: 'owner', bob: 'editor' } })
    t.stack.put(ACME, { externalId: 'X', name: 'X.docs-note', dirId: 'root', driveId: 'team' })
    const arrived = t.stack.pointerOf(ACME, 'X')!
    await t.emit(DRIVE.fileMoved, { id: arrived.fileId, instance: ACME, name: 'X.docs-note', metadata: { externalId: 'X', externalRole: 'editor' }, drive_id: 'team', actor: { sub: 'bob' }, from: { id: 'old', instance: BOB, dir_id: 'bob-folder', drive_id: '', actor: { sub: 'bob' } } })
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
    // Two batches of people, each read twice: the second time just before the commands are published
    expect(t.docs.calls.filter((c) => c.startsWith('entryPoints:')).length).toBe(4)
  })

  it('the night recomputes the accesses of the grants by batches, and a failure there does not stop the pointers', async () => {
    const t = setup(2)
    for (const id of ['A', 'B', 'C']) {
      t.docs.addDoc(id, id, { accesses: { alice: 'owner' } })
      t.docs.addGrant(id, { source_kind: 'group', source_id: 'rh', organization_id: 'acme', external_id: 'rh', role: 'reader' })
    }
    await t.resync.run()
    expect(t.docs.calls.filter((c) => c.startsWith('recompute:'))).toEqual(['recompute::2', 'recompute:B:2'])

    t.docs.recomputeGrantAccesses = async () => {
      throw new DocsError(503, 'down')
    }
    const report = await t.resync.run()
    expect(report.failures).toBe(1)
    expect(t.stack.names(ALICE)).toEqual(['A.docs-note', 'B.docs-note', 'C.docs-note'])
  })

  it('the sync keeps a pointer written after its read, and leaves the pointers of a drive the person owns', async () => {
    const t = setup(2)
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    t.stack.addDrive(ALICE, { id: 'mine', name: 'Mine', rootIds: ['root'], members: [] })
    t.stack.put(ALICE, { externalId: 'in-drive', name: 'Shared.docs-note', dirId: 'root', driveId: 'mine' })
    t.stack.put(ALICE, { externalId: 'stale', name: 'Stale.docs-note' })
    t.stack.put(ALICE, { externalId: 'late', name: 'Late.docs-note', asOf: '2099-01-01T00:00:00.000Z' })
    await t.resync.run()
    expect(t.stack.names(ALICE)).toEqual(['A.docs-note', 'Late.docs-note', 'Shared.docs-note'])
  })

  it('the sync aligns the trash of the owner pointer on Docs, and creates none for a document in the trash', async () => {
    const t = setup()
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    t.docs.addDoc('B', 'B', { accesses: { alice: 'owner' } })
    t.docs.addDoc('C', 'C', { accesses: { alice: 'owner', bob: 'reader' } })
    t.docs.docs.get('B')!.deleted = true
    t.docs.docs.get('C')!.deleted = true
    t.stack.put(ALICE, { externalId: 'A', name: 'A.docs-note', role: 'owner', trashed: true })
    t.stack.put(ALICE, { externalId: 'B', name: 'B.docs-note', role: 'owner' })
    t.stack.put(BOB, { externalId: 'C', name: 'C.docs-note', role: 'reader' })
    await t.resync.run()
    expect(t.stack.pointerOf(ALICE, 'A')!.trashed).toBe(false)
    expect(t.stack.pointerOf(ALICE, 'B')!.trashed).toBe(true)
    expect(t.stack.pointerOf(ALICE, 'C')).toBe(null)
    expect(t.stack.pointerOf(BOB, 'C')).toBe(null)
  })

  it('an access to a document that is gone is acknowledged, a missing route is an error', async () => {
    const t = setup()
    await expect(t.emit(DOCS.accessCreated, access('gone', 'bob'))).resolves.toBeDefined()
    expect(t.stack.sent).toEqual([])
    t.docs.entryPoints = async () => {
      throw new DocsError(404, 'Not Found', undefined, false)
    }
    await expect(t.emit(DOCS.accessCreated, access('gone', 'bob'))).rejects.toMatchObject({ status: 404 })
  })

  it('a sync is cut at the batch size and at 5 000 wanted entries', () => {
    const sync = (n: number) => ({ op: 'sync' as const, instance: ALICE, scope: 'personal' as const, asOf: at(1), wanted: Array.from({ length: n }, (_, i) => ({ externalId: `d${i}`, name: `d${i}` })) })
    expect(batches([sync(3000), sync(2000), sync(1)], 200).map((b) => b.length)).toEqual([2, 1])
    expect(batches([sync(6000), sync(1)], 200).map((b) => b.length)).toEqual([1, 1])
    expect(batches([sync(1), sync(1), sync(1)], 2).map((b) => b.length)).toEqual([2, 1])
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
    // The next night the stack finds nothing to write: its pointers are as they were
    const state = () => JSON.stringify([...t.stack.files].map(([instance, map]) => [instance, [...map.values()]]))
    const before = state()
    await t.resync.run()
    expect(state()).toBe(before)
  })
})
