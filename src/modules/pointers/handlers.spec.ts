import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Sql } from '../../db.ts'
import type { Incoming } from '../../events/envelope.ts'
import { DOCS, DRIVE } from '../../events/topology.ts'
import { FakeDocs } from '../../product/fake.ts'
import { ENSURE, FakeCommands, REMOVE, RESTORE, TRASH, type EnsureCommand, type FileCommand } from '../../stack/commands.ts'
import { closeTestDb, silentLogger, testDb } from '../../testing/db.ts'
import { createGrantSync } from '../grants/sync.ts'
import { createEntryPoints } from './entrypoints.ts'
import { pointerRoutes } from './handlers.ts'

const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service' }

describe('document and file events', () => {
  let sql: Sql
  let docs: FakeDocs
  let commands: FakeCommands
  let routes: ReturnType<typeof pointerRoutes>
  let entryPoints: ReturnType<typeof createEntryPoints>
  let counter = 0

  const event = (type: string, payload: unknown, actor?: string): Incoming => ({
    source: 'twake://test',
    id: `e${++counter}`,
    type,
    payload,
    actor
  })
  const handle = (type: string, payload: unknown, actor?: string) => routes[type]!(event(type, payload, actor))

  const settleEnsures = async () => {
    for (const cmd of commands.ofType(ENSURE) as EnsureCommand[]) {
      await entryPoints.ready({ requestId: cmd.requestId, command: ENSURE, instance: cmd.instance, fileId: cmd.fileId ?? `file-${cmd.instance}-${cmd.externalId}`, dirId: cmd.dirId ?? 'docs-dir', externalId: cmd.externalId })
    }
  }

  beforeEach(async () => {
    sql = await testDb()
    docs = new FakeDocs()
    commands = new FakeCommands()
    entryPoints = createEntryPoints({ sql, docs, commands, options, logger: silentLogger })
    const grants = createGrantSync({ sql, docs, logger: silentLogger })
    routes = pointerRoutes({ sql, docs, entryPoints, grants, options, logger: silentLogger })
    await sql`insert into users (sub, email, instance) values ('alice', 'alice@example.com', 'alice.example'),
      ('bob', 'bob@example.com', 'bob.example')`
    docs.addUser('alice', 'alice@example.com')
    docs.addUser('bob', 'bob@example.com')
    docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    await handle(DOCS.documentCreated, { id: 'A', title: 'A', parent_id: null, creator: 'alice' })
    await entryPoints.recompute('bob')
    await settleEnsures()
  })
  afterAll(closeTestDb)

  it('a document trashed in Docs: the owner pointer goes to the trash of Drive, the others go (T4)', async () => {
    await handle(DOCS.documentTrashed, { id: 'A', title: 'A', parent_id: null, creator: 'alice', deleted: true })
    expect((commands.ofType(TRASH) as FileCommand[]).map((c) => c.instance)).toEqual(['alice.example'])
    expect((commands.ofType(REMOVE) as FileCommand[]).map((c) => c.instance)).toEqual(['bob.example'])
    // Then the file.trashed echo of the owner's pointer changes nothing in Docs
    docs.calls = []
    await handle(DRIVE.fileTrashed, { id: 'file-alice.example-A', instance: 'alice.example', name: 'A.docs-note', metadata: { externalId: 'A' }, updated_by_apps: ['docs-side-service'] })
    expect(docs.calls.filter((c) => c.startsWith('trash'))).toEqual([])
    // Once Docs restored the document, a new file.trashed is a gesture of alice in Drive
    docs.docs.get('A')!.deleted = false
    await sql`update documents set deleted = false where id = 'A'`
    await handle(DRIVE.fileTrashed, { id: 'file-alice.example-A', instance: 'alice.example', name: 'A.docs-note', metadata: { externalId: 'A' }, updated_by_apps: ['docs-side-service', 'drive'] })
    expect(docs.calls.filter((c) => c.startsWith('trash'))).toEqual(['trash:alice:A'])
  })

  it('a document restored in Docs: the owner pointer comes back, bob gets his entry point again (T2)', async () => {
    await handle(DOCS.documentTrashed, { id: 'A', title: 'A', parent_id: null, creator: 'alice', deleted: true })
    const removed = commands.ofType(REMOVE)[0] as FileCommand
    await entryPoints.ready({ requestId: removed.requestId, command: REMOVE, instance: 'bob.example' })
    await handle(DOCS.documentRestored, { id: 'A', title: 'A', parent_id: null, creator: 'alice', deleted: false })
    expect((commands.ofType(RESTORE) as FileCommand[]).map((c) => c.instance)).toEqual(['alice.example'])
    const ensures = commands.ofType(ENSURE) as EnsureCommand[]
    expect(ensures.at(-1)).toMatchObject({ instance: 'bob.example', externalId: 'A', folder: 'Docs' })
  })

  it('the owner trashes the pointer in Drive: the document goes to the trash of Docs (T1)', async () => {
    await handle(DRIVE.fileTrashed, { id: 'file-alice.example-A', instance: 'alice.example', name: 'A.docs-note', metadata: { externalId: 'A' } })
    expect(docs.calls).toContain('trash:alice:A')
    expect(docs.docs.get('A')!.deleted).toBe(true)
  })

  it('a trashed document with a subpage keeps the owner pointer in the trash of Drive (T1, T2)', async () => {
    docs.addDoc('A1', 'A1', { parent: 'A' })
    await handle(DOCS.documentCreated, { id: 'A1', title: 'A1', parent_id: 'A', creator: 'alice' })
    await handle(DRIVE.fileTrashed, { id: 'file-alice.example-A', instance: 'alice.example', name: 'A.docs-note', metadata: { externalId: 'A' }, updated_by_apps: ['docs-side-service', 'drive'] })
    await handle(DOCS.documentTrashed, { id: 'A', title: 'A', parent_id: null, creator: 'alice', deleted: true })
    // The recompute of alice (holder of the subpage) does not remove her trashed pointer
    expect(new Set((commands.ofType(REMOVE) as FileCommand[]).map((c) => c.instance))).toEqual(new Set(['bob.example']))
    expect(await sql`select 1 from pointers where doc_id = 'A' and sub = 'alice'`).toHaveLength(1)
  })

  it('a reader trashes their pointer: it comes back (T3)', async () => {
    await handle(DRIVE.fileTrashed, { id: 'file-bob.example-A', instance: 'bob.example', name: 'A.docs-note', metadata: { externalId: 'A' } })
    expect(docs.docs.get('A')!.deleted).toBe(false)
    expect((commands.ofType(RESTORE) as FileCommand[]).map((c) => c.fileId)).toEqual(['file-bob.example-A'])
  })

  it('the owner restores the pointer in Drive: the document comes back in Docs', async () => {
    await handle(DOCS.documentTrashed, { id: 'A', title: 'A', parent_id: null, creator: 'alice', deleted: true })
    await handle(DRIVE.fileRestored, { id: 'file-alice.example-A', instance: 'alice.example', name: 'A.docs-note', metadata: { externalId: 'A' } })
    expect(docs.calls).toContain('restore:alice:A')
  })

  it('renamed in Drive by an editor the title follows; by a reader the pointer takes its title back (R2, R3)', async () => {
    docs.docs.get('A')!.accesses.set('bob', 'editor')
    await handle(DRIVE.fileUpdated, { id: 'file-bob.example-A', instance: 'bob.example', name: 'B.docs-note', metadata: { externalId: 'A', externalRole: 'reader' }, updated_by_apps: ['drive'] })
    expect(docs.docs.get('A')!.title).toBe('B')
    docs.docs.get('A')!.accesses.set('bob', 'reader')
    const before = commands.sent.length
    await handle(DRIVE.fileUpdated, { id: 'file-bob.example-A', instance: 'bob.example', name: 'C.docs-note', metadata: { externalId: 'A', externalRole: 'reader' }, updated_by_apps: ['drive'] })
    expect(docs.docs.get('A')!.title).toBe('B')
    const reset = commands.sent.slice(before).at(-1)!.cmd as EnsureCommand
    expect(reset).toMatchObject({ fileId: 'file-bob.example-A', name: 'A.docs-note' })
  })

  it('an echo of its own rename is ignored', async () => {
    const before = commands.sent.length
    await handle(DRIVE.fileUpdated, { id: 'file-bob.example-A', instance: 'bob.example', name: 'A.docs-note', metadata: { externalId: 'A', externalRole: 'reader' }, updated_by_apps: ['docs-side-service'] })
    expect(commands.sent.length).toBe(before)
    expect(docs.calls.filter((c) => c.startsWith('title'))).toEqual([])
  })

  it('a copy in Drive is a new document of the one who copies (M5, M6)', async () => {
    await handle(DRIVE.fileCopied, { id: 'file-bob-copy', instance: 'bob.example', dir_id: 'd1', name: 'A (copie).docs-note', metadata: { externalId: 'A', externalRole: 'reader' }, from: { id: 'file-bob.example-A', instance: 'bob.example' } })
    expect(docs.calls).toContain('duplicate:bob:A')
    expect(docs.docs.get('A-copy')!.title).toBe('A (copie)')
    const rewritten = commands.ofType(ENSURE).at(-1) as EnsureCommand
    expect(rewritten).toMatchObject({ fileId: 'file-bob-copy', externalId: 'A-copy', role: 'owner', instance: 'bob.example' })
  })

  it('a pointer destroyed in Drive is forgotten', async () => {
    await handle(DRIVE.fileDestroyed, { id: 'file-bob.example-A', instance: 'bob.example', name: 'A.docs-note', metadata: { externalId: 'A' } })
    const rows = await sql`select * from pointers where sub = 'bob'`
    expect(rows).toHaveLength(0)
  })

  it('a move in Docs recomputes the entry points of everyone with an access (M2, M3)', async () => {
    docs.addDoc('B', 'B', { accesses: { alice: 'owner' } })
    await handle(DOCS.documentCreated, { id: 'B', title: 'B', parent_id: null, creator: 'alice' })
    await settleEnsures()
    // A becomes a child of B: alice's pointer A goes, bob keeps his (no access to B)
    docs.docs.get('A')!.parentId = 'B'
    await handle(DOCS.documentMoved, { id: 'A', title: 'A', parent_id: 'B', creator: 'alice' })
    expect((commands.ofType(REMOVE) as FileCommand[]).map((c) => c.instance)).toEqual(['alice.example'])
  })

  describe('a pointer moved in or out of a shared drive', () => {
    const meta = { externalId: 'A', externalRole: 'owner' }
    // The pointer of the document, bob's own left aside
    const rowOfA = async () => (await sql`select * from pointers where doc_id = 'A' and sub is distinct from 'bob' order by id`) as unknown as Record<string, unknown>[]
    const settleRemoves = async () => {
      for (const cmd of commands.ofType(REMOVE) as FileCommand[]) {
        await entryPoints.ready({ requestId: cmd.requestId, command: REMOVE, instance: cmd.instance })
      }
    }

    beforeEach(async () => {
      // acme owns two drives; alice and bob write in the first, erin in the second
      await sql`insert into shared_drives (sharing_id, owner_instance, root_ids, name) values
        ('drive1', 'acme.example', '{root1}', 'Équipe'), ('drive2', 'acme.example', '{root2}', 'Projet')`
      await sql`insert into shared_drive_members (sharing_id, instance, read_only, status) values
        ('drive1', 'alice.example', false, 'ready'), ('drive1', 'bob.example', false, 'ready'), ('drive2', 'erin.example', false, 'ready')`
      await sql`insert into users (sub, email, instance) values ('erin', 'erin@example.com', 'erin.example')`
      docs.addUser('erin', 'erin@example.com')
    })

    const intoDrive1 = () =>
      handle(DRIVE.fileMoved, { id: 'file-acme-A', instance: 'acme.example', dir_id: 'root1', drive_id: 'drive1', name: 'A.docs-note', metadata: meta, from: { id: 'file-alice.example-A', instance: 'alice.example' } })

    it('the owner moves it into a drive: the row follows, the metadata are posed again, the members get the document, a member needs no personal pointer (S1, S2)', async () => {
      await intoDrive1()
      expect(await rowOfA()).toMatchObject([{ kind: 'shared_drive', instance: 'acme.example', file_id: 'file-acme-A', dir_id: 'root1', sharing_id: 'drive1', sub: null, role: 'owner' }])
      expect(commands.ofType(ENSURE).at(-1)).toMatchObject({ instance: 'acme.example', fileId: 'file-acme-A', externalId: 'A', role: 'owner' })
      expect(docs.calls).toContain('grant:A:drive1:editor')
      // bob, a member of the drive, loses his personal pointer
      expect((commands.ofType(REMOVE) as FileCommand[]).map((c) => c.fileId)).toEqual(['file-bob.example-A'])
      await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'grant-A-drive1', source_kind: 'shared_drive', source_id: 'drive1', name: 'Équipe', role: 'editor' })
      expect(docs.managed.get('A')).toEqual([{ email: 'bob@example.com', role: 'editor' }])
    })

    it('the owner takes it out to their Drive: the members lose the access of the drive, a direct access keeps its pointer (S3)', async () => {
      await intoDrive1()
      await settleRemoves()
      await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'grant-A-drive1', source_kind: 'shared_drive', source_id: 'drive1', name: 'Équipe', role: 'editor' })
      const before = commands.sent.length
      await handle(DRIVE.fileMoved, { id: 'file-alice-A2', instance: 'alice.example', dir_id: 'd1', name: 'A.docs-note', metadata: meta, from: { id: 'file-acme-A', instance: 'acme.example' } })
      expect(await rowOfA()).toMatchObject([{ kind: 'personal', instance: 'alice.example', file_id: 'file-alice-A2', dir_id: 'd1', sharing_id: null, sub: 'alice' }])
      expect(docs.calls).toContain('ungrant:grant-A-drive1')
      expect(docs.managed.get('A')).toEqual([])
      // bob reads A directly: his pointer comes back
      const ensures = commands.sent.slice(before).filter((s) => s.type === ENSURE).map((s) => s.cmd as EnsureCommand)
      expect(ensures.map((c) => c.instance).sort()).toEqual(['alice.example', 'bob.example'])
    })

    it('a reader moves their pointer into a drive: refused, the pointer comes back where it was (S11)', async () => {
      const before = commands.sent.length
      await handle(DRIVE.fileMoved, { id: 'file-acme-A3', instance: 'acme.example', dir_id: 'root1', drive_id: 'drive1', name: 'A.docs-note', metadata: { externalId: 'A', externalRole: 'reader' }, from: { id: 'file-bob.example-A', instance: 'bob.example' } })
      const sent = commands.sent.slice(before)
      expect(sent.map((s) => s.type)).toEqual([REMOVE, ENSURE])
      expect(sent[0]!.cmd).toMatchObject({ instance: 'acme.example', fileId: 'file-acme-A3' })
      expect(sent[1]!.cmd).toMatchObject({ instance: 'bob.example', externalId: 'A', dirId: 'docs-dir', role: 'reader' })
      expect(await sql`select kind, sub from pointers where doc_id = 'A' and sub = 'bob'`).toEqual([{ kind: 'personal', sub: 'bob' }])
      expect(docs.calls.filter((c) => c.startsWith('grant'))).toEqual([])
    })

    it('moved to another drive of the same instance: the old members lose the document, the new ones get it (S12)', async () => {
      await intoDrive1()
      await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'grant-A-drive1', source_kind: 'shared_drive', source_id: 'drive1', name: 'Équipe', role: 'editor' })
      // A move inside the drive changes nothing but the folder
      docs.calls = []
      await handle(DRIVE.fileMoved, { id: 'file-acme-A', instance: 'acme.example', dir_id: 'sub1', drive_id: 'drive1', name: 'A.docs-note', metadata: meta, from: { id: 'file-acme-A', instance: 'acme.example' } })
      expect(await rowOfA()).toMatchObject([{ sharing_id: 'drive1', dir_id: 'sub1' }])
      expect(docs.calls).toEqual([])
      await handle(DRIVE.fileMoved, { id: 'file-acme-A', instance: 'acme.example', dir_id: 'root2', drive_id: 'drive2', name: 'A.docs-note', metadata: meta, from: { id: 'file-acme-A', instance: 'acme.example' } })
      expect(await sql`select sharing_id, dir_id, instance, file_id from pointers where doc_id = 'A' and kind = 'shared_drive'`).toEqual([{ sharing_id: 'drive2', dir_id: 'root2', instance: 'acme.example', file_id: 'file-acme-A' }])
      // alice, owner but not a member of Projet, keeps an entry point of her own
      expect(commands.ofType(ENSURE).at(-1)).toMatchObject({ instance: 'alice.example', externalId: 'A', folder: 'Docs' })
      expect(docs.calls).toContain('ungrant:grant-A-drive1')
      expect(docs.calls).toContain('grant:A:drive2:editor')
      await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'grant-A-drive2', source_kind: 'shared_drive', source_id: 'drive2', name: 'Projet', role: 'editor' })
      expect(docs.managed.get('A')).toEqual([{ email: 'erin@example.com', role: 'editor' }])
    })
  })
})
