import pino from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDirectory } from '../directory/directory.ts'
import type { Incoming } from '../events/envelope.ts'
import type { Handler } from '../events/router.ts'
import { DOCS, DRIVE } from '../events/topology.ts'
import { FakeDocs } from '../product/fake.ts'
import { FakeStack } from '../stack/commands.ts'
import { docsRoutes } from './docs-events.ts'
import { driveRoutes } from './drive-events.ts'
import { createGrants } from './grants/grants.ts'
import { createPointers } from './pointers/reconcile.ts'
import { createResync } from './resync/resync.ts'

const logger = pino({ level: 'silent' })
const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service', batchSize: 200 }
const ACME = 'acme.example.net'
const BOB = 'bob.example.net'
const ALICE = 'alice.example.net'
const OWEN = 'owen.example.net'
const at = (seconds: number) => new Date(Date.UTC(2126, 10, 28, 10, 0, seconds)).toISOString()

const setup = () => {
  const docs = new FakeDocs()
  const stack = new FakeStack()
  const directory = new FakeDirectory()
  const pointers = createPointers({ docs, stack, directory, options, logger })
  const grants = createGrants({ docs, stack, directory, pointers, logger })
  const routes: Record<string, Handler> = { ...docsRoutes({ docs, pointers, grants, directory, options, logger }), ...driveRoutes({ docs, pointers, options, logger }) }
  for (const who of ['alice', 'bob', 'owen']) docs.addUser(who, `${who}@example.net`)
  const emit = (type: string, payload: object) => routes[type]!({ source: 't', id: 'e', type, payload: { updated_at: at(0), ...(type.startsWith('com.twake.drive.file.') && { mime: options.mime }), ...payload }, time: at(0) } as Incoming)
  /** The stack tells the files it created for the service, each once */
  const told: { instance: string; fileId: string; proof?: string }[] = []
  const echoes = async () => {
    for (const c of stack.created.splice(0)) {
      told.push(c)
      await echo(c)
    }
  }
  const echo = async (c: { instance: string; fileId: string; proof?: string }) => {
    const p = stack.files.get(c.instance)?.get(c.fileId)
    if (p) await emit(DRIVE.fileCreated, { id: c.fileId, instance: c.instance, name: p.name, dir_id: p.dirId, metadata: { externalId: p.externalId }, drive_id: p.driveId ?? '', drive_name: 'X', written_by: options.app, creation_proof: c.proof })
  }
  const resync = createResync({ docs, pointers, grants, batchSize: 200, logger })
  const drives = (doc: string) => [...docs.grantsById.values()].filter((g) => g.document_id === doc).map((g) => g.source_id)
  return { docs, stack, directory, emit, echoes, echo, told, resync, drives }
}

describe('the grant of a drive on a document created there', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
    t.stack.addDrive(ACME, { id: 'x', name: 'X', rootIds: ['x-root'], members: [{ instance: ALICE, email: 'alice@example.net', readOnly: false, status: 'ready' }, { instance: BOB, email: 'bob@example.net', readOnly: false, status: 'ready' }] })
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
  })
  const create = async (instance = ACME, dir_id = 'x-root') => {
    const proof = t.docs.giveProof('M', 'alice')
    await t.emit(DOCS.documentCreated, { id: 'M', title: 'M', parent_id: null, creator: 'alice', placement: { instance, dir_id, proof } })
  }
  const moveOut = (extra: object = {}) => t.emit(DRIVE.fileMoved, { id: 'p', instance: BOB, name: 'M.docs-note', metadata: { externalId: 'M' }, by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, actor: { sub: 'bob' }, drive_id: '', from: { id: 'p0', instance: ACME, dir_id: 'x-root', drive_id: 'x' }, updated_at: at(5), ...extra })

  it('is posed once, by the event of that creation', async () => {
    await create()
    await t.echoes()
    expect(t.drives('M')).toEqual(['x'])
    t.docs.grantsById.clear()
    await t.echo(t.told[0]!)
    expect(t.drives('M')).toEqual([])
  })

  it('is posed in a drive of the creator', async () => {
    t.stack.addDrive(ALICE, { id: 'mine', name: 'Mine', rootIds: ['mine-root'], members: [] })
    await create(ALICE, 'mine-root')
    await t.echoes()
    expect(t.drives('M')).toEqual(['mine'])
  })

  it('is not posed by a pointer that has no proof, whoever is on the instance', async () => {
    for (const proof of [undefined, '', 'wrong']) await t.emit(DRIVE.fileCreated, { id: 'p', instance: ACME, name: 'M', metadata: { externalId: 'M' }, drive_id: 'x', written_by: options.app, creation_proof: proof })
    expect(t.drives('M')).toEqual([])
  })

  // A, B: a reader whose Docs folder is a drive, gone before the event or of an instance Docs does not know
  it.each([
    ['still reads it', () => t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false })],
    ['left it', () => undefined],
    ['is on an instance Docs does not know', () => { t.docs.addUser('bob', 'bob@example.net', null); t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false }) }]
  ])('is not posed on the drive of a reader who %s', async (_, given) => {
    given()
    await t.emit(DRIVE.fileCreated, { id: 'p', instance: BOB, name: 'M', metadata: { externalId: 'M' }, drive_id: 'bob-docs', written_by: options.app, actor: { sub: 'bob' } })
    expect(t.drives('M')).toEqual([])
  })

  it('C: is not posed by the pointer a refused move puts back, once the owner took the document out', async () => {
    const g = t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'x', owner_instance: ACME, role: 'editor' })
    await moveOut()
    expect(t.stack.sent.at(-1)).toMatchObject({ op: 'ensure', instance: ACME, dirId: 'x-root' })
    await t.docs.deleteGrant('M', g)
    await t.echoes()
    expect(t.drives('M')).toEqual([])
  })

  it('D: is posed when the owner of the drive already reads the document', async () => {
    t.stack.addDrive(OWEN, { id: 'o', name: 'O', rootIds: ['o-root'], members: [{ instance: ALICE, email: 'alice@example.net', readOnly: false, status: 'ready' }] })
    await create(OWEN, 'o-root')
    t.docs.docs.get('M')!.accesses.set('owen', { role: 'reader', managed: false })
    await t.echoes()
    expect(t.drives('M')).toEqual(['o'])
  })

  it('B1: is not posed when a personal folder is shared after the creation, whatever writes a pointer there', async () => {
    await create(ALICE, 'mine')
    await t.echoes()
    t.stack.addDrive(ALICE, { id: 'later', name: 'Later', rootIds: ['mine', 'docs-folder'], members: [{ instance: BOB, email: 'bob@example.net', readOnly: false, status: 'ready' }] })
    await moveOut({ from: { id: 'p0', instance: ALICE, dir_id: 'mine', drive_id: 'later' } })
    t.stack.files.get(ALICE)?.clear()
    await t.resync.run()
    await t.echoes()
    for (const c of t.told) await t.echo(c)
    expect(t.drives('M')).toEqual([])
  })

  it('is posed by the event of the creation that comes after a refused move', async () => {
    await create()
    await moveOut()
    await t.echoes()
    expect(t.drives('M')).toEqual(['x'])
  })

  it('is not posed after a move that was done, nor once the creator is no longer the owner', async () => {
    await create()
    await t.emit(DRIVE.fileMoved, { id: 'p', instance: ACME, name: 'M.docs-note', metadata: { externalId: 'M' }, by: 'member', author: { instance: ALICE, email: 'alice@example.net' }, drive_id: '', from: { id: 'p', instance: ACME, dir_id: 'x-root', drive_id: 'x' } })
    await t.echoes()
    expect(t.drives('M')).toEqual([])
    await create()
    t.docs.docs.get('M')!.accesses.set('alice', { role: 'editor', managed: false })
    t.stack.created = t.told.slice()
    await t.echoes()
    expect(t.drives('M')).toEqual([])
  })

  it('is not posed where the stack falls back, and is gone for good', async () => {
    t.stack.drives.get('x')!.members[0]!.readOnly = true
    await create()
    await t.echoes()
    t.stack.addDrive(ALICE, { id: 'docs', name: 'Docs', rootIds: ['docs-folder'], members: [] })
    for (const c of t.told) await t.echo(c)
    expect(t.drives('M')).toEqual([])
  })

  it('a proof that is worth nothing, or a document in the trash, is a normal end, told in the log', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const wrong = { id: 'p', instance: ACME, name: 'M', metadata: { externalId: 'M' }, drive_id: 'x', written_by: options.app, creation_proof: 'wrong' }
    await expect(t.emit(DRIVE.fileCreated, wrong)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'M', drive: 'x' }), expect.stringContaining('proof'))
    await create()
    t.docs.docs.get('M')!.deleted = true
    await expect(t.echoes()).resolves.toBeUndefined()
    expect(t.drives('M')).toEqual([])
    warn.mockRestore()
  })
})

describe('who makes a gesture', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
  })
  const base = { id: 'p', instance: ALICE, name: 'New.docs-note', metadata: { externalId: 'M', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive' }

  it.each(['link', 'other', undefined])('%s is nobody: nothing is done in the name of the owner', async (by) => {
    const title = () => t.docs.docs.get('M')!.title
    await t.emit(DRIVE.fileUpdated, { ...base, by })
    await t.emit(DRIVE.fileTrashed, { ...base, by })
    await t.emit(DRIVE.fileRestored, { ...base, by })
    await t.emit(DRIVE.fileMoved, { ...base, by, dir_id: 'x-root', drive_id: 'x', drive_name: 'X', from: { id: 'p', instance: ALICE, dir_id: 'd', drive_id: '' } })
    await t.emit(DRIVE.fileCopied, { ...base, id: 'c', by, metadata: { externalId: 'M', externalCopyOf: 'p' }, drive_id: 'x' })
    expect([title(), t.docs.docs.get('M')!.deleted, t.docs.docs.size, t.docs.grantsById.size]).toEqual(['M', false, 1, 0])
    expect(t.docs.calls.filter((c) => /^(gesture|copy|driveGrant)/.test(c))).toEqual([])
    // The pointer follows Docs: its name, out of the trash, where it was; the copy goes
    expect(t.stack.sent).toEqual([
      expect.objectContaining({ op: 'ensure', name: 'M.docs-note', fileId: 'p' }),
      expect.objectContaining({ op: 'restore', fileId: 'p' }),
      // It names the folder the refused move went to: moved on since, the stack leaves it
      expect.objectContaining({ op: 'ensure', dirId: 'd', refusedDirId: 'x-root', fileId: 'p' }),
      expect.objectContaining({ op: 'trash', fileId: 'c' })
    ])
  })

  it('a refused move to another instance from no known folder sends no remove: the pointer stays where it arrived', async () => {
    await t.emit(DRIVE.fileMoved, { ...base, id: 'p2', instance: BOB, by: 'link', dir_id: 'x-root', drive_id: 'x', from: { id: 'p', instance: ALICE, drive_id: '' } })
    expect(t.stack.sent).toEqual([])
  })

  it('a refused move from no known folder names no folder of the refused move', async () => {
    await t.emit(DRIVE.fileMoved, { ...base, by: 'link', dir_id: 'x-root', drive_id: 'x', from: { id: 'p', instance: ALICE, drive_id: '' } })
    expect(t.stack.sent).toHaveLength(1)
    expect(t.stack.sent[0]).not.toHaveProperty('refusedDirId', expect.anything())
  })

  it('a member is judged as the author, never as the owner; a member without an author is nobody', async () => {
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false })
    await t.emit(DRIVE.fileTrashed, { ...base, by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' } })
    await t.emit(DRIVE.fileTrashed, { ...base, by: 'member' })
    expect(t.docs.docs.get('M')!.deleted).toBe(false)
    await t.emit(DRIVE.fileTrashed, { ...base, by: 'owner' })
    expect(t.docs.docs.get('M')!.deleted).toBe(true)
  })

  // The stack names as the writer the last app dated at the write: the service, for a folder moved just after a creation
  it('a gesture someone makes is never taken for a write of the service', async () => {
    await t.emit(DRIVE.fileMoved, { ...base, by: 'owner', written_by: options.app, drive_id: 'b', drive_name: 'B', from: { id: 'p', instance: ALICE, dir_id: 'folder', drive_id: '' } })
    expect([...t.docs.grantsById.values()].map((g) => g.source_id)).toEqual(['b'])
    const proof = t.docs.giveProof('M', 'alice')
    await t.emit(DRIVE.fileCreated, { ...base, by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, written_by: options.app, drive_id: 'c', creation_proof: proof })
    expect([...t.docs.grantsById.values()].map((g) => g.source_id)).toEqual(['b'])
  })

  it('24: a link copies nothing into a drive', async () => {
    await t.emit(DRIVE.fileCopied, { ...base, id: 'c', by: 'link', metadata: { externalId: 'M', externalCopyOf: 'p' }, drive_id: 'nested', drive_name: 'Nested' })
    expect([t.docs.docs.size, t.docs.grantsById.size]).toEqual([1, 0])
  })

  it('28: a folder a member moved to another drive is judged for the member, and the pointer stays', async () => {
    t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'a', owner_instance: ALICE, role: 'editor' })
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'editor', managed: true })
    await t.emit(DRIVE.fileMoved, { ...base, by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, drive_id: 'b', drive_name: 'B', dir_id: 'folder', from: { id: 'p', instance: ALICE, dir_id: 'folder', drive_id: 'a' } })
    expect([...t.docs.grantsById.values()].map((g) => g.source_id)).toEqual(['a'])
    expect(t.stack.sent).toEqual([])
  })

  it('28: so does it from a drive that does not hold the document, and by a link', async () => {
    const move = { ...base, drive_id: 'b', drive_name: 'B', from: { id: 'p', instance: ALICE, dir_id: 'folder', drive_id: 'a' }, dir_id: 'folder' }
    await t.emit(DRIVE.fileMoved, { ...move, by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' } })
    await t.emit(DRIVE.fileMoved, { ...move, by: 'link' })
    expect(t.stack.sent).toEqual([])
    expect(t.docs.grantsById.size).toBe(0)
  })

  it('a move refused between two instances goes back, though the roots of both have the same id', async () => {
    t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'o', owner_instance: OWEN, role: 'editor' })
    const root = 'io.cozy.files.root-dir'
    await t.emit(DRIVE.fileMoved, { ...base, instance: BOB, dir_id: root, drive_id: '', by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, from: { id: 'p0', instance: OWEN, dir_id: root, drive_id: 'o' } })
    expect(t.stack.sent).toEqual([
      expect.objectContaining({ op: 'remove', instance: BOB, fileId: 'p' }),
      expect.objectContaining({ op: 'ensure', instance: OWEN, dirId: root })
    ])
  })

  it('24 bis: a link copies nothing in a drive that holds the source', async () => {
    t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'x', owner_instance: ALICE, role: 'editor' })
    await t.emit(DRIVE.fileCopied, { ...base, id: 'c', by: 'link', metadata: { externalId: 'M', externalCopyOf: 'p' }, drive_id: 'x' })
    expect([t.docs.docs.size, t.docs.grantsById.size]).toEqual([1, 1])
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c' })])
  })

  it('the author is brought in step before the others of the instance of arrival, and the owner of the drive left never', async () => {
    // Docs knows her e-mail alone: her instance would find nobody
    t.docs.addUser('bob', 'bob@example.net', null)
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'administrator', managed: false })
    t.docs.docs.get('M')!.accesses.set('owen', { role: 'reader', managed: false })
    await t.emit(DRIVE.fileMoved, { ...base, instance: BOB, drive_id: '', by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, actor: { sub: 'owen' }, from: { id: 'p0', instance: OWEN, dir_id: 'o', drive_id: 'o' } })
    const reads = t.docs.calls.filter((c) => c.startsWith('entryPoints:'))
    expect(reads.length).toBeGreaterThan(0)
    for (const r of reads) expect(r).toBe('entryPoints:bob@M')
  })

  // E, F: a refused move out of a drive that does not hold the document
  it('is refused at once, and the people of the document on the instance of arrival keep their pointers', async () => {
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false })
    t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'p' })
    const move = { ...base, instance: BOB, drive_id: '', by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, from: { id: 'p0', instance: OWEN, dir_id: 'o-root', drive_id: 'o' }, actor: { sub: 'owen' } }
    await expect(t.emit(DRIVE.fileMoved, move)).resolves.toBeUndefined()
    expect(t.stack.names(BOB)).toEqual(['M.docs-note'])
    expect(t.stack.names(OWEN)).toEqual([])
  })

  it('leaves the pointer in the folder a person of the document moved it to, in her personal space', async () => {
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false })
    t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'p', dirId: 'origin' })
    await t.emit(DRIVE.fileMoved, { ...base, instance: BOB, drive_id: '', dir_id: 'origin', by: 'owner', actor: { sub: 'bob' }, from: { id: 'p0', instance: OWEN, dir_id: 'o-root', drive_id: 'o' } })
    expect(t.stack.sent.filter((c) => c.op === 'remove' || c.op === 'trash')).toEqual([])
    expect(t.stack.files.get(BOB)?.get('p')).toMatchObject({ dirId: 'origin', role: 'reader' })
  })

  it('gives the pointer she moved her role, though she has another one of the document', async () => {
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false })
    t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'q', role: 'reader' })
    t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'p', dirId: 'origin', role: 'owner' })
    await t.emit(DRIVE.fileMoved, { ...base, instance: BOB, drive_id: '', dir_id: 'origin', by: 'owner', actor: { sub: 'bob' }, from: { id: 'p0', instance: OWEN, dir_id: 'o-root', drive_id: 'o' } })
    expect(t.stack.files.get(BOB)?.get('p')).toMatchObject({ dirId: 'origin', role: 'reader' })
  })

  it('removes the pointer of a person Docs ties to another instance, as before', async () => {
    t.docs.addUser('bob', 'bob@example.net', OWEN)
    t.docs.docs.get('M')!.accesses.set('bob', { role: 'reader', managed: false })
    t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'p', dirId: 'origin', role: 'owner' })
    await t.emit(DRIVE.fileMoved, { ...base, instance: BOB, drive_id: '', dir_id: 'origin', by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, from: { id: 'p0', instance: OWEN, dir_id: 'o-root', drive_id: 'o' } })
    expect(t.stack.sent).toContainEqual(expect.objectContaining({ op: 'remove', instance: BOB, fileId: 'p' }))
    expect(t.stack.files.get(BOB)?.get('p')).toBeUndefined()
  })

  it('goes to the trash when nobody of the document is on the instance of arrival', async () => {
    t.stack.put(BOB, { externalId: 'M', name: 'M.docs-note', fileId: 'p' })
    await t.emit(DRIVE.fileMoved, { ...base, instance: BOB, drive_id: '', by: 'member', author: { instance: `https://${BOB}`, email: 'bob@example.net' }, from: { id: 'p0', instance: OWEN, dir_id: 'o-root', drive_id: 'o' } })
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', instance: BOB, fileId: 'p' })])
  })
})

describe('the access of a creation from Drive, handled before its document', () => {
  let t: ReturnType<typeof setup>
  beforeEach(() => {
    t = setup()
    t.stack.addDrive(ACME, { id: 'x', name: 'X', rootIds: ['x-root'], members: [{ instance: ALICE, email: 'alice@example.net', readOnly: false, status: 'ready' }] })
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
  })
  const access = (extra: object = { placed: true }) => ({ document_id: 'M', sub: 'alice', email: 'alice@example.net', workplace_fqdn: ALICE, role: 'owner', ...extra })
  const creation = (instance: string, dir_id: string) => ({ id: 'M', title: 'M', parent_id: null, creator: 'alice', placement: { instance, dir_id, proof: t.docs.giveProof('M', 'alice') } })

  it('leaves the pointer to the creation, in a personal folder', async () => {
    const event = creation(ALICE, 'mine')
    await t.emit(DOCS.accessCreated, access())
    await t.emit(DOCS.documentCreated, event)
    expect(t.stack.created).toEqual([expect.objectContaining({ instance: ALICE, proof: event.placement.proof })])
    expect(t.stack.pointerOf(ALICE, 'M')?.dirId).toBe('mine')
  })

  it('leaves the pointer to the creation, in the drive of someone else', async () => {
    await t.emit(DOCS.accessCreated, access())
    await t.emit(DOCS.documentCreated, creation(ACME, 'x-root'))
    await t.echoes()
    expect(t.stack.names(ALICE)).toEqual([])
    expect(t.stack.pointerOf(ACME, 'M')?.driveId).toBe('x')
    expect(t.drives('M')).toEqual(['x'])
  })

  it('an access of an older Docs, without the mark, still gives the pointer', async () => {
    await t.emit(DOCS.accessCreated, access({}))
    expect(t.stack.names(ALICE)).toEqual(['M.docs-note'])
  })

  it.each([DOCS.accessUpdated, DOCS.accessDeleted])('%s is followed, marked or not', async (type) => {
    await t.emit(type, access())
    expect(t.stack.names(ALICE)).toEqual(['M.docs-note'])
  })

  it.each(['bücher.example.net', 'xn--bcher-kva.example.net'])('takes a placement on %s for the instance of the creator', async (placed) => {
    const home = 'xn--bcher-kva.example.net'
    t.docs.addUser('alice', 'alice@example.net', home)
    const event = creation(placed, 'mine')
    await t.emit(DOCS.documentCreated, event)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'ensure', instance: home, role: 'owner', dirId: 'mine', proof: event.placement.proof })])
  })

  describe('a creator Docs knows no instance for', () => {
    beforeEach(async () => {
      t.docs.addUser('alice', 'alice@example.net', null)
      await t.emit(DOCS.accessCreated, access({ placed: true, workplace_fqdn: null }))
    })

    it('gets the pointer in the chosen folder, with the proof, from the instance of the directory', async () => {
      t.directory.located.set('alice@example.net', 'Alice.Example.NET')
      const event = creation(ALICE, 'mine')
      await t.emit(DOCS.documentCreated, event)
      expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'ensure', instance: ALICE, role: 'owner', dirId: 'mine', proof: event.placement.proof })])
    })

    it('puts the pointer and the grant in the drive she created in', async () => {
      t.directory.located.set('alice@example.net', 'Alice.Example.NET')
      const event = creation(ACME, 'x-root')
      await t.emit(DOCS.documentCreated, event)
      expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'ensure', instance: ACME, dirId: 'x-root', member: ALICE, proof: event.placement.proof })])
      await t.echoes()
      expect(t.drives('M')).toEqual(['x'])
    })

    it('is brought in step, without the folder, when the directory knows no instance either', async () => {
      await t.emit(DOCS.documentCreated, creation(ACME, 'x-root'))
      expect(t.docs.calls).toContain('entryPoints:alice@M')
      expect(t.stack.sent).toEqual([])
    })
  })
})
