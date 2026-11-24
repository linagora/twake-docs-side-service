import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Sql } from '../../db.ts'
import type { Incoming } from '../../events/envelope.ts'
import { DOCS, DRIVE, PLATFORM } from '../../events/topology.ts'
import { FakeDocs } from '../../product/fake.ts'
import { ENSURE, FakeCommands, type EnsureCommand } from '../../stack/commands.ts'
import { closeTestDb, silentLogger, testDb } from '../../testing/db.ts'
import { driveRoutes } from '../drives/handlers.ts'
import { groupRoutes } from '../groups/handlers.ts'
import { createEntryPoints } from '../pointers/entrypoints.ts'
import { pointerRoutes } from '../pointers/handlers.ts'
import { createGrantSync, groupDocId } from './sync.ts'

const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service' }

describe('grants: groups and shared drives', () => {
  let sql: Sql
  let docs: FakeDocs
  let commands: FakeCommands
  let routes: Record<string, (event: Incoming) => Promise<void>>
  let entryPoints: ReturnType<typeof createEntryPoints>
  let counter = 0

  const handle = (type: string, payload: unknown, actor?: string) =>
    routes[type]!({ source: 'twake://test', id: `e${++counter}`, type, payload, actor })

  const settleEnsures = async () => {
    for (const cmd of commands.ofType(ENSURE) as EnsureCommand[]) {
      await entryPoints.ready({ requestId: cmd.requestId, command: ENSURE, instance: cmd.instance, fileId: `file-${cmd.instance}-${cmd.externalId}`, dirId: cmd.dirId ?? 'docs-dir', externalId: cmd.externalId })
    }
  }

  const group = {
    organizationId: 'acme',
    id: 'rh',
    name: 'RH',
    members: [
      { username: 'alice', email: 'alice@example.com', workplaceFqdn: 'alice.example' },
      { username: 'bob', email: 'Bob@example.com', workplaceFqdn: 'bob.example' }
    ]
  }
  const groupId = groupDocId('acme', 'rh')

  beforeEach(async () => {
    sql = await testDb()
    docs = new FakeDocs()
    commands = new FakeCommands()
    entryPoints = createEntryPoints({ sql, docs, commands, options, logger: silentLogger })
    const grants = createGrantSync({ sql, docs, logger: silentLogger })
    routes = {
      ...pointerRoutes({ sql, docs, entryPoints, grants, options, logger: silentLogger }),
      ...groupRoutes({ sql, docs, grants }),
      ...driveRoutes({ sql, grants })
    }
    await sql`insert into users (sub, email, instance) values ('alice', 'alice@example.com', 'alice.example'),
      ('bob', 'bob@example.com', 'bob.example'), ('erin', 'erin@example.com', 'erin.example')`
    docs.addUser('alice', 'alice@example.com')
    docs.addUser('bob', 'bob@example.com')
    docs.addUser('erin', 'erin@example.com')
    docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    await handle(DOCS.documentCreated, { id: 'A', title: 'A', parent_id: null, creator: 'alice' })
  })
  afterAll(closeTestDb)

  it('matches the id of the stack for a group', () => {
    expect(groupId).toMatch(/^b2b-group-[0-9a-f]{32}$/)
  })

  it('a grant on a group gives each member an access, the owner excepted; members follow the group', async () => {
    await handle(PLATFORM.groupCreated, group)
    await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'g1', source_kind: 'group', source_id: groupId, name: 'RH', role: 'editor' })
    expect(docs.managed.get('A')).toEqual([{ email: 'bob@example.com', role: 'editor' }])

    await handle(PLATFORM.groupMemberAdded, { organizationId: 'acme', id: 'rh', members: [{ username: 'erin', email: 'erin@example.com' }] })
    expect(docs.managed.get('A')?.map((a) => a.email).sort()).toEqual(['bob@example.com', 'erin@example.com'])

    await handle(PLATFORM.groupMemberRemoved, { organizationId: 'acme', id: 'rh', members: [{ email: 'bob@example.com' }] })
    expect(docs.managed.get('A')).toEqual([{ email: 'erin@example.com', role: 'editor' }])

    await handle(DOCS.grantUpdated, { document_id: 'A', grant_id: 'g1', source_kind: 'group', source_id: groupId, name: 'RH', role: 'reader' })
    expect(docs.managed.get('A')).toEqual([{ email: 'erin@example.com', role: 'reader' }])

    await handle(DOCS.grantDeleted, { document_id: 'A', grant_id: 'g1', source_kind: 'group', source_id: groupId, name: 'RH', role: 'reader' })
    expect(docs.managed.get('A')).toEqual([])
  })

  it('two grants: the strongest role wins; a deleted group takes its accesses away', async () => {
    await handle(PLATFORM.groupCreated, group)
    await handle(PLATFORM.groupCreated, { ...group, id: 'dev', name: 'Dev', members: [{ email: 'bob@example.com' }] })
    await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'g1', source_kind: 'group', source_id: groupId, name: 'RH', role: 'reader' })
    await handle(DOCS.grantCreated, { document_id: 'A', grant_id: 'g2', source_kind: 'group', source_id: groupDocId('acme', 'dev'), name: 'Dev', role: 'editor' })
    expect(docs.managed.get('A')).toEqual([{ email: 'bob@example.com', role: 'editor' }])
    await handle(PLATFORM.groupDeleted, { organizationId: 'acme', id: 'dev' })
    expect(docs.managed.get('A')).toEqual([{ email: 'bob@example.com', role: 'reader' }])
    // The grant of the deleted group is removed from Docs: its line leaves the dialog (G8)
    expect(docs.calls).toContain('ungrant:g2')
  })

  it('a document created in a shared drive is granted to the members of the drive', async () => {
    const member = (who: string, extra: Record<string, unknown> = {}) => ({
      sharing_id: 'drive1', instance: 'http://acme.example', owner: true, sharer: 'http://acme.example', drive: true,
      member: `http://${who}.example`, read_only: false, status: 'ready', file_ids: ['root1'], name: 'Équipe', ...extra
    })
    await handle(DRIVE.memberAdded, member('alice'))
    await handle(DRIVE.memberAdded, member('bob', { read_only: true }))
    await handle(DRIVE.memberAdded, member('erin', { status: 'pending' }))

    docs.addDoc('B', 'B', { accesses: { alice: 'owner' } })
    await handle(DOCS.documentCreated, { id: 'B', title: 'B', parent_id: null, creator: 'alice', placement: { instance: 'acme.example', dir_id: 'root1' } })
    await settleEnsures()
    // The side service asked Docs for the grant of the drive, and Docs tells it
    expect(docs.calls).toContain('grant:B:drive1:editor')
    await handle(DOCS.grantCreated, { document_id: 'B', grant_id: 'grant-B-drive1', source_kind: 'shared_drive', source_id: 'drive1', name: 'Équipe', role: 'editor' })
    // bob reads, erin has not accepted yet, alice owns
    expect(docs.managed.get('B')).toEqual([{ email: 'bob@example.com', role: 'reader' }])

    await handle(DRIVE.memberUpdated, member('erin', { status: 'ready' }))
    expect(docs.managed.get('B')?.map((a) => `${a.email}=${a.role}`).sort()).toEqual(['bob@example.com=reader', 'erin@example.com=editor'])

    await handle(DRIVE.memberRemoved, member('bob'))
    expect(docs.managed.get('B')).toEqual([{ email: 'erin@example.com', role: 'editor' }])
  })
})
