import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Sql } from '../../db.ts'
import { FakeDocs } from '../../product/fake.ts'
import { ENSURE, FakeCommands, type EnsureCommand } from '../../stack/commands.ts'
import { closeTestDb, silentLogger, testDb } from '../../testing/db.ts'
import { createGrantSync } from '../grants/sync.ts'
import { createEntryPoints } from '../pointers/entrypoints.ts'
import { createResync } from './resync.ts'

const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service' }

describe('resync', () => {
  let sql: Sql
  let docs: FakeDocs
  let commands: FakeCommands

  beforeEach(async () => {
    sql = await testDb()
    docs = new FakeDocs()
    commands = new FakeCommands()
    await sql`insert into users (sub, email, instance) values ('alice', 'alice@example.com', 'alice.example'),
      ('bob', 'bob@example.com', 'bob.example')`
    docs.addUser('alice', 'alice@example.com')
    docs.addUser('bob', 'bob@example.com')
  })
  afterAll(closeTestDb)

  it('writes the pointers and the managed accesses the events would have (F4)', async () => {
    // An access given while the side service missed the event
    docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    await sql`insert into documents (id, title, creator) values ('A', 'A', 'alice')`
    // A grant whose event was lost too
    await sql`insert into grants (grant_id, doc_id, source_kind, source_id, role) values ('g1', 'A', 'group', 'grp', 'editor')`
    await sql`insert into group_members (org_id, group_id, email) values ('acme', 'grp', 'bob@example.com')`

    const entryPoints = createEntryPoints({ sql, docs, commands, options, logger: silentLogger })
    const grants = createGrantSync({ sql, docs, logger: silentLogger })
    const report = await createResync({ sql, entryPoints, grants, logger: silentLogger }).run()

    expect(report).toEqual({ users: 2, documents: 1, failures: 0 })
    const ensures = commands.ofType(ENSURE) as EnsureCommand[]
    expect(ensures.map((c) => `${c.instance}:${c.externalId}`).sort()).toEqual(['alice.example:A', 'bob.example:A'])
    expect(docs.managed.get('A')).toEqual([{ email: 'bob@example.com', role: 'editor' }])
  })
})
