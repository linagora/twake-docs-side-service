import { DeadLetterError } from '@linagora/rabbitmq-client'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import { createDirectory, DirectoryError, FakeDirectory } from '../directory/directory.ts'
import { MalformedEventError, type Incoming } from '../events/envelope.ts'
import type { Handler } from '../events/router.ts'
import { DOCS, DRIVE, PLATFORM } from '../events/topology.ts'
import { createDocsClient } from '../product/api.ts'
import { FakeDocs } from '../product/fake.ts'
import { DocsError } from '../product/port.ts'
import { FakeStack } from '../stack/commands.ts'
import { docsRoutes } from './docs-events.ts'
import { driveRoutes } from './drive-events.ts'
import { createGrants, groupDocId } from './grants/grants.ts'
import { platformRoutes } from './platform-events.ts'
import { createPointers, pointerName, titleOf } from './pointers/reconcile.ts'
import { buildLanguageMapper } from './settings/language.ts'

const logger = pino({ level: 'silent' })
const ldapRestHmac = { serviceId: 'docs-side-service', secret: 's' }
const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service', batchSize: 200 }
const ACME = 'acme.example.net'
const ALICE = 'alice.example.net'
const BOB = 'bob.example.net'
const at = (s: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, s)).toISOString()

const setup = () => {
  const docs = new FakeDocs()
  const stack = new FakeStack()
  const directory = new FakeDirectory()
  const pointers = createPointers({ docs, stack, directory, options, logger })
  const grants = createGrants({ docs, stack, directory, pointers, logger })
  const routes: Record<string, Handler> = {
    ...docsRoutes({ docs, pointers, grants, directory, options, logger }),
    ...driveRoutes({ docs, pointers, options, logger }),
    ...platformRoutes({ docs, pointers, grants, languageOverrides: {}, logger })
  }
  let n = 0
  /** An event at a given time */
  const at_ = (type: string, payload: unknown, time: string) => {
    const by = type.startsWith('com.twake.drive.file.') && (payload as { written_by?: string }).written_by !== options.app && { by: 'author' in (payload as object) ? 'member' : 'owner' }
    // As the stack: every file event names the type of the file
    const file = type.startsWith('com.twake.drive.file.') && { mime: options.mime, ...by }
    return routes[type]!({ source: 'test', id: `e${n++}`, type, payload: file ? { ...file, ...(payload as object) } : payload, time })
  }
  const emit = (type: string, payload: unknown) => at_(type, payload, new Date().toISOString())
  for (const who of ['alice', 'bob', 'mallory', 'frank']) docs.addUser(who, `${who}@example.net`)
  return { docs, stack, directory, pointers, emit, routes: at_ }
}

const grantsOf = (t: ReturnType<typeof setup>, doc: string) => [...t.docs.grantsById.values()].filter((g) => g.document_id === doc)

describe('a forged pointer does not give a drive a document it cannot read (B1)', () => {
  it('a copy without actor of a document the drive holds no grant on is refused, and the file goes', async () => {
    const t = setup()
    t.docs.addDoc('SECRET', 'Secret', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileCopied, { id: 'forged-copy', instance: ACME, name: 'x.docs-note', metadata: { externalId: 'SECRET', externalCopyOf: 'forged' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    expect([...t.docs.docs.keys()].filter((id) => id.startsWith('SECRET-copy'))).toEqual([])
    expect(t.docs.grantsById.size).toBe(0)
    // In the trash, not destroyed: the person can take it out if it was a mistake
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', instance: ACME, fileId: 'forged-copy' })])
  })

  // B2C: the actor of an event is the owner of the instance, Owen, who can read the document; the author is the member who wrote
  const familyCopy = (t: ReturnType<typeof setup>, member: string) => {
    t.docs.addUser('owen', 'owen@example.net')
    t.docs.addDoc('SECRET', 'Secret', { accesses: { alice: 'owner', owen: 'reader', bob: 'reader' } })
    return t.emit(DRIVE.fileCopied, {
      id: 'copy',
      instance: 'owen.example.net',
      name: 'x.docs-note',
      metadata: { externalId: 'SECRET', externalCopyOf: 'orig' },
      actor: { sub: 'owen' },
      author: { instance: `${member}.example.net`, email: `${member}@example.net` },
      drive_id: 'family',
      drive_name: 'Famille',
      written_by: 'drive',
      updated_at: at(1)
    })
  }

  it('a member of the drive of Owen who can read the source gets the copy', async () => {
    const t = setup()
    await familyCopy(t, 'bob')
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('SECRET-copy'))!
    expect(copy).toBeDefined()
    expect(grantsOf(t, copy).map((g) => g.source_id)).toEqual(['family'])
  })

  it('a member of the drive of Owen who cannot read the source gets nothing, though Owen can, and the file goes', async () => {
    const t = setup()
    await familyCopy(t, 'mallory')
    expect(t.docs.copies.size).toBe(0)
    expect(t.docs.grantsById.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'copy' })])
  })

  it('a member of a drive that holds a grant on the source, whose access is not yet in Docs, gets the copy once Docs knows her', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    const grant = t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.docs.putGrantMembers(grant, [{ email: 'bob@example.net', workplace_fqdn: BOB }], at(0))
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'In (copie).docs-note', metadata: { externalId: 'IN', externalCopyOf: 'o' }, author: { instance: BOB, email: 'bob@example.net' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('IN-copy'))!
    expect(grantsOf(t, copy).map((g) => g.source_id)).toEqual(['team'])
    expect(t.stack.sent.some((it) => it.op === 'trash' || it.op === 'remove')).toBe(false)
  })

  const newcomerCopy = (t: ReturnType<typeof setup>, extra: object = {}) =>
    t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'In (copie).docs-note', metadata: { externalId: 'IN', externalCopyOf: 'o' }, author: { instance: 'newcomer.example.net', email: 'newcomer@example.net' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1), ...extra })

  it('a member Docs has no account for gets the copy in the name of the owner of the source, in the drive that holds a grant on it', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await newcomerCopy(t)
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('IN-copy'))!
    expect(t.docs.roleOf(copy, 'alice')).toBe('owner')
    expect(grantsOf(t, copy).map((g) => g.source_id)).toEqual(['team'])
    expect(t.stack.sent.some((it) => it.op === 'trash' || it.op === 'remove')).toBe(false)
  })

  it('a copy Docs refuses with 403 is never made in the name of the owner', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    let calls = 0
    t.docs.copy = async () => {
      calls++
      throw new DocsError(403, 'forbidden', 'forbidden', true)
    }
    await newcomerCopy(t)
    expect(calls).toBe(1)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })

  it('an author whose email is not the one of the account of their instance is refused, never copied in the name of the owner', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await newcomerCopy(t, { author: { instance: BOB, email: 'mallory@example.net' } })
    expect(t.docs.copies.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })

  it('no account and no grant of the drive on the source: refused, to the trash', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    await newcomerCopy(t)
    expect(t.docs.copies.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })

  it('no account and a file in no drive: refused, to the trash', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await newcomerCopy(t, { drive_id: undefined, drive_name: undefined })
    expect(t.docs.copies.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })

  it('the same member is refused when the drive holds no grant on the source: the file goes to the trash', async () => {
    const t = setup()
    t.docs.addDoc('SECRET', 'Secret', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'S (copie).docs-note', metadata: { externalId: 'SECRET', externalCopyOf: 'o' }, author: { instance: 'newcomer.example.net', email: 'newcomer@example.net' }, drive_id: 'team', written_by: 'drive', updated_at: at(1) })
    expect(t.docs.copies.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })

  it('a copy the drive is entitled to is made: the source is in the drive, or the person reads it', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'In (copie).docs-note', metadata: { externalId: 'IN', externalCopyOf: 'o' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('IN-copy'))!
    expect(grantsOf(t, copy).map((g) => g.source_id)).toEqual(['team'])
    t.docs.addDoc('MINE', 'Mine', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileCopied, { id: 'c2', instance: ALICE, name: 'Mine (copie).docs-note', metadata: { externalId: 'MINE', externalCopyOf: 'o' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })
    expect([...t.docs.docs.keys()].filter((id) => id.startsWith('MINE-copy'))).toHaveLength(1)
  })

  it('a copy is tried again, not trashed, when Docs does not say whether the person reads the source', async () => {
    const answers = [
      new DocsError(401, 'GET /api/v1.0/documents/MINE/: 401 {"detail":"Invalid server-to-server token."}', undefined, true),
      new DocsError(404, 'GET /api/v1.0/documents/MINE/: 404 <html>Not Found</html>')
    ]
    for (const answer of answers) {
      const t = setup()
      t.docs.addDoc('MINE', 'Mine', { accesses: { alice: 'owner' } })
      const copied = { id: 'c2', instance: ALICE, name: 'Mine (copie).docs-note', metadata: { externalId: 'MINE', externalCopyOf: 'o' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) }
      vi.spyOn(t.docs, 'getDocument').mockRejectedValueOnce(answer)
      await expect(t.emit(DRIVE.fileCopied, copied)).rejects.toBe(answer)
      expect(t.stack.sent).toEqual([])
      await t.emit(DRIVE.fileCopied, copied)
      expect([...t.docs.docs.keys()].filter((id) => id.startsWith('MINE-copy'))).toHaveLength(1)
    }
  })

  it('a copy goes to the trash when Docs says the person has no access to the source, or that it is gone', async () => {
    for (const [id, source] of [['c3', 'SECRET'], ['c4', 'GONE']]) {
      const t = setup()
      t.docs.addDoc('SECRET', 'Secret', { accesses: { bob: 'owner' } })
      await t.emit(DRIVE.fileCopied, { id, instance: ALICE, name: 'x.docs-note', metadata: { externalId: source, externalCopyOf: 'o' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })
      expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: id })])
    }
  })

  it('a copy of a document the person reads by its link alone is made for her, not trashed', async () => {
    const t = setup()
    t.docs.addDoc('OPEN', 'Open', { accesses: { bob: 'owner' }, link: true })
    await t.emit(DRIVE.fileCopied, { id: 'c6', instance: ALICE, name: 'Open (copie).docs-note', metadata: { externalId: 'OPEN', externalCopyOf: 'o' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })
    expect(t.stack.sent.some((it) => it.op === 'trash' || it.op === 'remove')).toBe(false)
    expect([...t.docs.docs.keys()].filter((id) => id.startsWith('OPEN-copy'))).toHaveLength(1)
  })

  it('a copy read by its link alone in a shared drive goes to its members, as after a move into the drive', async () => {
    const t = setup()
    t.docs.addDoc('OPEN', 'Open', { accesses: { bob: 'owner' }, link: true })
    await t.emit(DRIVE.fileCopied, { id: 'c7', instance: ALICE, name: 'Open (copie).docs-note', metadata: { externalId: 'OPEN', externalCopyOf: 'o' }, actor: { sub: 'alice' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('OPEN-copy'))!
    expect(copy).toBeDefined()
    expect(t.stack.sent.some((it) => it.op === 'trash' || it.op === 'remove')).toBe(false)
    expect(grantsOf(t, copy)).toHaveLength(1)
  })

  it('a copy by a person Docs does not know yet stays where it is, its message tried again', async () => {
    const t = setup()
    t.docs.addDoc('MINE', 'Mine', { accesses: { alice: 'owner' } })
    const copied = { id: 'c5', instance: 'newcomer.example.net', name: 'Mine (copie).docs-note', metadata: { externalId: 'MINE', externalCopyOf: 'o' }, actor: { sub: 'newcomer' }, written_by: 'drive', updated_at: at(1) }
    await expect(t.emit(DRIVE.fileCopied, copied)).rejects.toMatchObject({ status: 401, reason: 'unknown_user' })
    expect(t.stack.sent).toEqual([])
  })

  it('the client reads a refusal of Docs as no access, no document, or nobody to act for, and anything else as it came', async () => {
    const client = (status: number, body: string) => createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async () => new Response(body, { status })) as typeof globalThis.fetch })
    const read = (status: number, body: string) => client(status, body).getDocument({ sub: 'alice', instance: ALICE }, 'D').catch((err: DocsError) => [err.status, err.reason ?? null])
    expect(await read(403, '{"detail":"You do not have permission to perform this action."}')).toEqual([403, 'no_access'])
    expect(await read(404, '{"detail":"No Document matches the given query."}')).toEqual([404, 'no_document'])
    expect(await read(401, '{"detail":"Unknown user."}')).toEqual([401, 'unknown_user'])
    expect(await read(401, '{"detail":"Invalid server-to-server token."}')).toEqual([401, null])
    expect(await read(404, '<html>Not Found</html>')).toEqual([404, null])
    expect(await read(403, '<html>Forbidden</html>')).toEqual([403, null])
  })

  it('a move without actor between two drives is refused when the drive left holds no grant on the document', async () => {
    const t = setup()
    t.docs.addDoc('SECRET', 'Secret', { accesses: { alice: 'owner' } })
    // Docs cannot prove it: tried again for ten seconds, then given up, and never a grant
    await expect(t.emit(DRIVE.fileMoved, { id: 'f', instance: ACME, name: 'x.docs-note', metadata: { externalId: 'SECRET' }, drive_id: 'team', drive_name: 'Team', from: { id: 'f', instance: ACME, dir_id: 'a-root', drive_id: 'other' }, updated_at: at(1) })).rejects.toMatchObject({ reason: 'unproven' })
    expect(grantsOf(t, 'SECRET')).toHaveLength(0)
  })

  it('a move without actor is made when the drive left holds a grant on the document', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'other', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileMoved, { id: 'f', instance: ACME, name: 'D.docs-note', metadata: { externalId: 'D' }, drive_id: 'team', drive_name: 'Team', from: { id: 'f', instance: ACME, dir_id: 'a-root', drive_id: 'other' }, updated_at: at(1) })
    expect(grantsOf(t, 'D').map((g) => g.source_id)).toEqual(['team'])
  })

  // A move needs the right to manage the document, which Docs decides for the author: a reader member of two drives
  // could otherwise give the second one an editor grant on it
  const authored = (author: string, actor?: string) => ({
    id: 'f',
    instance: ACME,
    name: 'D.docs-note',
    metadata: { externalId: 'D' },
    dir_id: 'team-root',
    drive_id: 'team',
    drive_name: 'Team',
    ...(actor ? { actor: { sub: actor } } : {}),
    author: { instance: `${author}.example.net`, email: `${author}@example.net` },
    from: { id: 'f', instance: ACME, dir_id: 'a-root', drive_id: 'other' },
    written_by: 'drive',
    updated_at: at(1)
  })

  it('a reader, member of two drives of an organization, cannot move the pointer from one to the other', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner', mallory: 'reader' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'other', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileMoved, authored('mallory'))
    expect(grantsOf(t, 'D').map((g) => g.source_id)).toEqual(['other'])
    expect(t.stack.sent.length).toBeGreaterThan(0) // the pointer goes back
  })

  it('the same, in the drives of Owen: the right is the one of the member, not Owen\'s', async () => {
    const t = setup()
    t.docs.addUser('owen', 'owen@example.net')
    t.docs.addDoc('D', 'D', { accesses: { owen: 'owner', mallory: 'reader' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'other', owner_instance: 'owen.example.net', role: 'editor' })
    await t.emit(DRIVE.fileMoved, { ...authored('mallory', 'owen'), instance: 'owen.example.net' })
    expect(grantsOf(t, 'D').map((g) => g.source_id)).toEqual(['other'])
  })

  it('a member who owns or administers the document moves it between drives', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner', bob: 'administrator' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'other', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileMoved, authored('bob'))
    expect(grantsOf(t, 'D').map((g) => g.source_id)).toEqual(['team'])
  })

  it('a member Docs does not know cannot move it either', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'other', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileMoved, authored('stranger'))
    expect(grantsOf(t, 'D').map((g) => g.source_id)).toEqual(['other'])
  })
})

describe('the members of a drive (B2)', () => {
  it('removing an invited person who never accepted (no instance) takes only her away', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    const g = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.docs.putGrantMembers(g, [{ email: 'bob@example.net', workplace_fqdn: BOB }, { email: 'frank@example.net' }], at(0))
    expect(t.docs.roleOf('S', 'frank')).toBe('editor')
    await t.emit(DRIVE.memberRemoved, { sharing_id: 'team', instance: ACME, owner: true, drive: true, email: 'frank@example.net', read_only: false, status: 'revoked', file_ids: [] })
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
    expect(t.docs.roleOf('S', 'frank')).toBe(null)
  })

  it('a member event with neither instance nor e-mail is ignored', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    const g = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.docs.putGrantMembers(g, [{ email: 'bob@example.net', workplace_fqdn: BOB }], at(0))
    await t.emit(DRIVE.memberRemoved, { sharing_id: 'team', instance: ACME, owner: true, drive: true, status: 'revoked' })
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
  })

  it('a member whose status is not ready loses her access', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    const g = t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.docs.putGrantMembers(g, [{ email: 'bob@example.net', workplace_fqdn: BOB }], at(0))
    await t.emit(DRIVE.memberUpdated, { sharing_id: 'team', instance: ACME, owner: true, drive: true, member: `https://${BOB}`, email: 'bob@example.net', status: 'revoked' })
    expect(t.docs.roleOf('S', 'bob')).toBe(null)
  })
})

describe('a grant of a drive in late (C2)', () => {
  it('a copy moved out of its drive before file.copied is handled does not get the grant of the drive it left', async () => {
    const t = setup()
    t.docs.addDoc('M', 'M', { accesses: { alice: 'owner' } })
    t.docs.addGrant('M', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    const base = { name: 'M (copie).docs-note', metadata: { externalId: 'M', externalRole: 'owner', externalCopyOf: 'orig' }, author: { instance: ALICE, email: 'alice@example.net' }, written_by: 'drive' }
    await t.emit(DRIVE.fileMoved, { ...base, id: 'c-alice', instance: ALICE, from: { id: 'c', instance: ACME, dir_id: 'root', drive_id: 'team' }, updated_at: at(2) })
    await t.emit(DRIVE.fileCopied, { ...base, id: 'c', instance: ACME, drive_id: 'team', drive_name: 'Team', updated_at: at(1) })
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('M-copy'))!
    expect(grantsOf(t, copy)).toHaveLength(0)
  })
})

describe('what Docs, ldap-rest and the stack answer (C5, C6)', () => {
  it('a gesture by a person Docs does not know is an error, so that it is delivered again', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    await expect(t.emit(DRIVE.fileTrashed, { id: 'f', instance: 'nobody.example.net', name: 'D.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, actor: { sub: 'nobody' }, written_by: 'drive', updated_at: at(1) })).rejects.toBeInstanceOf(DocsError)
  })

  it('the client reads no_document as gone and no_user as an error', async () => {
    const answer = (reason: string) => createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async () => new Response(JSON.stringify({ applied: false, reason }), { status: 404 })) as typeof globalThis.fetch })
    expect(await answer('no_document').applyGesture('D', { field: 'trash', asOf: at(1), sub: 'alice' })).toBe('gone')
    await expect(answer('no_user').applyGesture('D', { field: 'trash', asOf: at(1), sub: 'nobody' })).rejects.toMatchObject({ status: 404, reason: 'no_user' })
    await expect(answer('no_user').copy('D', { key: 'k', sub: 'nobody', title: 'T' })).rejects.toMatchObject({ reason: 'no_user' })
  })

  it('a 404 of ldap-rest is an error, not an empty group', async () => {
    const fetch = (async () => new Response('<html>Not Found</html>', { status: 404 })) as typeof globalThis.fetch
    const directory = createDirectory({ ldapRestUrl: 'http://ldap-without-prefix', ldapRestHmac, fetch })
    await expect(directory.groupMembers('acme', 'rh')).rejects.toBeInstanceOf(DirectoryError)
  })
})

describe('the instance of a person (C8)', () => {
  it('the instance Docs knows comes first, and a person whose event names another one is skipped', async () => {
    const t = setup()
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    await t.pointers.reconcile([{ sub: null, email: 'bob@example.net', instance: 'carol.example.net' }])
    expect(t.stack.sent.some((it) => it.instance === 'carol.example.net')).toBe(false)
    await t.pointers.reconcile([{ sub: null, email: 'bob@example.net', instance: BOB }])
    expect(t.stack.names(BOB)).toEqual(['A.docs-note'])
  })
})

describe('names, titles and ids (C9, minors)', () => {
  it('a rename that adds " (2026)" is applied, one that only carries the suffix of the stack is not', async () => {
    const t = setup()
    t.docs.addDoc('B', 'Budget', { accesses: { alice: 'owner' } })
    const rename = (name: string, from: string | undefined, seconds: number) =>
      t.emit(DRIVE.fileUpdated, { id: 'b', instance: ALICE, name, metadata: { externalId: 'B', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', from: from ? { id: 'b', instance: ALICE, name: from } : undefined, updated_at: at(seconds) })
    await rename('Budget (2).docs-note', 'Budget.docs-note', 1)
    expect(t.docs.docs.get('B')!.title).toBe('Budget')
    await rename('Budget (2026).docs-note', 'Budget.docs-note', 2)
    expect(t.docs.docs.get('B')!.title).toBe('Budget (2026)')
    // The stack counts "(3)", "(12)": the suffix of a folder with many names. A year, or any longer number, is a title
    await rename('Budget (3).docs-note', 'Budget (2026).docs-note', 3)
    expect(t.docs.docs.get('B')!.title).toBe('Budget (3)')
    await rename('Budget (12).docs-note', 'Budget (3).docs-note', 4)
    expect(t.docs.docs.get('B')!.title).toBe('Budget (12)')
    await rename('Budget (123).docs-note', 'Budget (12).docs-note', 5)
    expect(t.docs.docs.get('B')!.title).toBe('Budget (123)')
  })

  it('a suffix counts for the stack only when the name before was the title without it', async () => {
    const t = setup()
    t.docs.addDoc('B', 'Budget', { accesses: { alice: 'owner' } })
    const rename = (name: string, from: string | undefined, seconds: number) =>
      t.emit(DRIVE.fileUpdated, { id: 'b', instance: ALICE, name, metadata: { externalId: 'B', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', from: from ? { id: 'b', instance: ALICE, name: from } : undefined, updated_at: at(seconds) })
    // Renamed from another name to "Plan (12)": that is what the person typed
    await rename('Plan (12).docs-note', 'Old.docs-note', 1)
    expect(t.docs.docs.get('B')!.title).toBe('Plan (12)')
    // "Plan (12)" and "Plan" in the folder: the stack gives "Plan (12)" to a rename to "Plan", the title is "Plan"
    t.docs.docs.get('B')!.title = 'Plan'
    await rename('Plan (12).docs-note', 'Plan.docs-note', 2)
    expect(t.docs.docs.get('B')!.title).toBe('Plan')
    // Without the name before, nothing is known: the name is the title
    await rename('Plan (7).docs-note', undefined, 3)
    expect(t.docs.docs.get('B')!.title).toBe('Plan (7)')
  })

  it('an id that is not a safe id is refused, and a path is encoded', async () => {
    const t = setup()
    await expect(t.emit(DRIVE.fileTrashed, { id: 'f', instance: ALICE, name: 'x.docs-note', metadata: { externalId: '../users/?x=', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })).resolves.toBeUndefined()
    expect(t.docs.calls).toEqual([])
    const urls: string[] = []
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async (url: string) => (urls.push(url), new Response('{"grants":[]}', { status: 200 }))) as unknown as typeof globalThis.fetch })
    await docs.document('a/b?c')
    expect(urls[0]).toBe('http://docs/twake/documents/a%2Fb%3Fc/')
  })

  it('an invalid date of an event is refused at the door', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    await expect(t.emit(DRIVE.fileTrashed, { id: 'f', instance: ALICE, name: 'D.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: 'yesterday' })).rejects.toMatchObject({ name: 'MalformedEventError' })
  })

  it('an e-mail of another person for a new account goes to the dead letters', async () => {
    const t = setup()
    t.docs.ensureUser = async () => {
      throw new DocsError(409, 'email of another person', undefined, true)
    }
    await expect(t.emit(PLATFORM.userCreated, { twakeId: 'zed', internalEmail: 'zed@example.net', workplaceFqdn: 'zed.example.net' })).rejects.toBeInstanceOf(DeadLetterError)
  })
})

describe('the rules the first suite did not check', () => {
  it('the write of the service itself is not taken for a gesture: a reader trash it wrote back loops nowhere', async () => {
    const t = setup()
    t.docs.addDoc('T', 'T', { accesses: { alice: 'owner', bob: 'reader' } })
    const file = t.stack.put(BOB, { externalId: 'T', name: 'T.docs-note', role: 'reader', trashed: true })
    await t.emit(DRIVE.fileTrashed, { id: file.fileId, instance: BOB, name: 'T.docs-note', metadata: { externalId: 'T', externalRole: 'reader' }, written_by: 'docs-side-service', actor: { sub: 'bob' }, updated_at: at(1) })
    expect(t.stack.sent).toEqual([])
    expect(t.docs.calls).toEqual([])
    const proof = t.docs.giveProof('T', 'alice')
    await t.emit(DRIVE.fileCreated, { id: 'y', instance: ACME, name: 'T.docs-note', metadata: { externalId: 'T' }, drive_id: 'team2', written_by: 'someone-else', creation_proof: proof })
    expect(grantsOf(t, 'T')).toHaveLength(0)
    await t.emit(DRIVE.fileCreated, { id: 'x', instance: ACME, name: 'T.docs-note', metadata: { externalId: 'T' }, drive_id: 'team', written_by: 'docs-side-service', creation_proof: proof })
    expect(grantsOf(t, 'T')).toHaveLength(1)
  })

  it('the entry points are read before the time every command carries', async () => {
    const t = setup()
    t.docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    let lastRead = ''
    const read = t.docs.entryPoints.bind(t.docs)
    t.docs.entryPoints = async (people, within) => {
      lastRead = new Date().toISOString()
      await new Promise((resolve) => setTimeout(resolve, 15))
      return read(people, within)
    }
    await t.pointers.reconcile([{ sub: 'alice' }])
    expect(t.stack.sent.length).toBeGreaterThan(0)
    for (const it of t.stack.sent) expect(it.asOf <= lastRead).toBe(true)
  })

  it('a move within one drive, or within the Drive, changes nothing in Docs', async () => {
    const t = setup()
    t.docs.addDoc('W', 'W', { accesses: { alice: 'owner' } })
    t.docs.addGrant('W', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileMoved, { id: 'w', instance: ACME, name: 'W.docs-note', metadata: { externalId: 'W' }, drive_id: 'team', actor: { sub: 'bob' }, from: { id: 'w', instance: ACME, dir_id: 'a', drive_id: 'team' }, updated_at: at(1) })
    expect(t.docs.calls).toEqual([])
    expect(t.stack.sent).toEqual([])
    expect(grantsOf(t, 'W')).toHaveLength(1)
  })

  it('a move of a document that is gone does nothing', async () => {
    const t = setup()
    await t.emit(DRIVE.fileMoved, { id: 'w', instance: ACME, name: 'W.docs-note', metadata: { externalId: 'GONE' }, drive_id: 'team', actor: { sub: 'alice' }, from: { id: 'w', instance: ALICE, dir_id: 'a', drive_id: '' }, updated_at: at(1) })
    expect(t.stack.sent).toEqual([])
    expect(t.docs.grantsById.size).toBe(0)
  })

  it('the times of the platform are seconds or dates', async () => {
    const t = setup()
    await t.emit(PLATFORM.settingsUpdated, { timestamp: 1_764_000_000, payload: { email: 'bob@example.net', language: 'de' } })
    expect(t.docs.people.get('bob')!.settingsAt).toBe(new Date(1_764_000_000 * 1000).toISOString())
  })

  // RV-05, INH-02 (twake-qa of 01/12): a member invited by e-mail, pending or revoked, has no instance
  it('a member without instance in the state of a drive is left aside, the others get the document', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    const state = { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], at: at(5), members: [
      { member: '', email: 'carol@example.net', read_only: false, status: 'revoked' },
      { email: 'dave@example.net', read_only: false, status: 'mail-not-sent' },
      { member: `https://${BOB}`, email: 'bob@example.net', read_only: false, status: 'ready' }
    ] }
    await t.emit(DRIVE.driveState, state)
    expect(t.docs.calls.filter((c) => c.startsWith('putSourceMembers:')).map((c) => c.split(':').at(-1))).toEqual(['bob@example.net'])
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
  })

  // S14, S16 (acceptance of 01/12): a drive of 142 documents took 35 s per state, one call and one reconcile per document
  it('the state of a drive is one call to Docs, and brings its members in step only within the documents it reports', async () => {
    const t = setup()
    for (const id of ['A', 'B', 'C']) {
      t.docs.addDoc(id, id, { accesses: { alice: 'owner' } })
      t.docs.addGrant(id, { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    }
    const bob = { member: `https://${BOB}`, email: 'bob@example.net', read_only: false, status: 'ready' }
    const state = { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], at: at(5), members: [bob] }
    await t.emit(DRIVE.driveState, state)
    expect(t.docs.calls.filter((c) => c.startsWith('putSourceMembers:'))).toHaveLength(1)
    expect(['A', 'B', 'C'].map((id) => t.docs.roleOf(id, 'bob'))).toEqual(['editor', 'editor', 'editor'])

    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    const calls = t.docs.calls.length
    const sent = t.stack.sent.length
    await t.emit(DRIVE.driveState, { ...state, at: at(6) })
    const reads = t.docs.calls.slice(calls).filter((c) => c.startsWith('entryPoints:'))
    // Within the new document only, each member once, and no full sync
    expect(reads).toEqual(['entryPoints:bob@D', 'entryPoints:bob@D'])
    expect(t.stack.sent.slice(sent).map((it) => it.op)).toEqual(['remove'])
    expect(t.docs.roleOf('D', 'bob')).toBe('editor')

    const after = t.stack.sent.length
    await t.emit(DRIVE.driveState, { ...state, at: at(7) })
    expect(t.stack.sent.slice(after)).toEqual([])
  })

  // The state is the full list: leaving out a member who should be there takes the document away from her
  it.each([
    ['a ready member whose read_only is not a boolean', [{ member: `https://${BOB}`, email: 'bob@example.net', read_only: 'false', status: 'ready' }]],
    ['a ready member without instance', [{ email: 'bob@example.net', read_only: false, status: 'ready' }]],
    ['a list with no member at all', [42, 'x', null]]
  ])('the state of a drive with %s is malformed, the members stay', async (_, members) => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    const ok = [{ member: `https://${BOB}`, email: 'bob@example.net', read_only: false, status: 'ready' }]
    await t.emit(DRIVE.driveState, { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], at: at(5), members: ok })
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
    const calls = t.docs.calls.length
    await expect(t.emit(DRIVE.driveState, { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], at: at(6), members })).rejects.toMatchObject({ name: 'MalformedEventError' })
    expect(t.docs.calls.slice(calls).filter((c) => c.startsWith('putSourceMembers:'))).toEqual([])
    expect(t.docs.roleOf('S', 'bob')).toBe('editor')
  })

  it('a state of a drive Docs fails to take is redelivered', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    const state = { sharing_id: 'team', instance: ACME, name: 'Team', file_ids: [], members: [{ member: `https://${BOB}`, email: 'Bob@Example.net', read_only: false, status: 'ready' }], at: at(5) }
    await t.emit(DRIVE.driveState, state)
    expect(t.docs.calls.some((c) => c.endsWith(':bob@example.net'))).toBe(true)
    t.docs.putSourceMembers = async () => {
      throw new DocsError(500, 'boom')
    }
    await expect(t.emit(DRIVE.driveState, state)).rejects.toMatchObject({ status: 500 })
  })

  it('the sub of the account wins over the twake id', async () => {
    const t = setup()
    await t.emit(PLATFORM.userCreated, { twakeId: 'twake-1', sub: 'sub-1', internalEmail: 'new@example.net', workplaceFqdn: 'new.example.net' })
    expect(t.docs.calls).toContain('ensureUser:sub-1')
  })

  it('the group events and entry points of a document that is gone do not fail', async () => {
    const t = setup()
    await expect(t.emit(DOCS.accessCreated, { document_id: 'GONE', sub: 'alice', email: 'alice@example.net', workplace_fqdn: ALICE })).resolves.toBeUndefined()
  })
})

describe('a member of a drive acts with her own rights, not the owner of the drive (B2C)', () => {
  const OWEN = 'owen.example.net'
  const onPointer = (type: string, member: string, extra: object = {}) => ({
    id: 'p',
    instance: OWEN,
    name: 'D.docs-note',
    metadata: { externalId: 'D', externalRole: 'owner' },
    actor: { sub: 'owen' },
    author: { instance: `${member}.example.net`, email: `${member}@example.net` },
    drive_id: 'family',
    written_by: 'drive',
    updated_at: at(1),
    ...extra
  })
  const world = (roles: Record<string, 'owner' | 'editor' | 'reader'>) => {
    const t = setup()
    t.docs.addUser('owen', 'owen@example.net')
    t.docs.addDoc('D', 'D', { accesses: roles })
    return t
  }

  it('a member who only reads renames her pointer: the title stays, the name comes back', async () => {
    const t = world({ alice: 'owner', owen: 'editor', bob: 'reader' })
    await t.emit(DRIVE.fileUpdated, onPointer(DRIVE.fileUpdated, 'bob', { name: 'Mine.docs-note' }))
    expect(t.docs.docs.get('D')!.title).toBe('D')
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'ensure', name: 'D.docs-note' })])
  })

  it('a member who edits renames: the title changes, though Owen only reads', async () => {
    const t = world({ alice: 'owner', owen: 'reader', bob: 'editor' })
    await t.emit(DRIVE.fileUpdated, onPointer(DRIVE.fileUpdated, 'bob', { name: 'Mine.docs-note' }))
    expect(t.docs.docs.get('D')!.title).toBe('Mine')
  })

  it('a member who does not own the document trashes her pointer: it comes back, the document stays', async () => {
    const t = world({ owen: 'owner', bob: 'editor' })
    await t.emit(DRIVE.fileTrashed, onPointer(DRIVE.fileTrashed, 'bob'))
    expect(t.docs.docs.get('D')!.deleted).toBe(false)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'restore', fileId: 'p' })])
  })

  it('a member who owns the document trashes it, and restores it', async () => {
    const t = world({ owen: 'reader', bob: 'owner' })
    await t.emit(DRIVE.fileTrashed, onPointer(DRIVE.fileTrashed, 'bob'))
    expect(t.docs.docs.get('D')!.deleted).toBe(true)
    await t.emit(DRIVE.fileRestored, onPointer(DRIVE.fileRestored, 'bob', { updated_at: at(2) }))
    expect(t.docs.docs.get('D')!.deleted).toBe(false)
  })

  it('the copy a member makes is hers, and a copy Docs refuses sends the file to the trash', async () => {
    const t = world({ alice: 'owner', owen: 'reader', bob: 'reader' })
    await t.emit(DRIVE.fileCopied, onPointer(DRIVE.fileCopied, 'bob', { metadata: { externalId: 'D', externalCopyOf: 'o' } }))
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('D-copy'))!
    expect(t.docs.roleOf(copy, 'bob')).toBe('owner')
    expect(t.docs.roleOf(copy, 'owen')).toBe(null)
    const refused = world({ alice: 'owner', owen: 'reader', bob: 'reader' })
    refused.docs.copy = async () => {
      // As Docs answers: {"applied": false, "reason": "forbidden"}
      throw new DocsError(403, 'forbidden', 'forbidden', true)
    }
    await refused.emit(DRIVE.fileCopied, onPointer(DRIVE.fileCopied, 'bob', { metadata: { externalId: 'D', externalCopyOf: 'o' } }))
    expect(refused.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'p' })])
  })

  it('a member who reads the source by its link alone gets her copy; one Docs does not know on her instance does not', async () => {
    const t = world({ alice: 'owner' })
    t.docs.docs.get('D')!.link = true
    await t.emit(DRIVE.fileCopied, onPointer(DRIVE.fileCopied, 'bob', { metadata: { externalId: 'D', externalCopyOf: 'o' } }))
    const copy = [...t.docs.docs.keys()].find((id) => id.startsWith('D-copy'))!
    expect(t.docs.roleOf(copy, 'bob')).toBe('owner')
    expect(t.stack.sent.some((it) => it.op === 'trash')).toBe(false)
    const unknown = world({ alice: 'owner' })
    unknown.docs.docs.get('D')!.link = true
    await unknown.emit(DRIVE.fileCopied, onPointer(DRIVE.fileCopied, 'nobody', { metadata: { externalId: 'D', externalCopyOf: 'o' } }))
    expect(unknown.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'p' })])
  })

  it('the client sends the e-mail of the author with a gesture and a copy', async () => {
    const bodies: Record<string, unknown>[] = []
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async (_url: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response('{"id":"c","created":true}', { status: 200 }))) as unknown as typeof globalThis.fetch })
    await docs.applyGesture('D', { field: 'title', asOf: at(1), sub: 'owen', authorEmail: 'bob@example.net', title: 'T' })
    await docs.copy('D', { key: 'k', sub: 'owen', authorEmail: 'bob@example.net', title: 'T' })
    expect(bodies.map((b) => b['author_email'])).toEqual(['bob@example.net', 'bob@example.net'])
  })
})

describe('the author is known by her instance and her e-mail together', () => {
  const OWEN = 'owen.example.net'
  const forged = (type: string, extra: object = {}) => ({
    id: 'p',
    instance: OWEN,
    name: 'Mine.docs-note',
    metadata: { externalId: 'D', externalRole: 'owner' },
    actor: { sub: 'owen' },
    // The e-mail of bob on the instance of mallory
    author: { instance: 'mallory.example.net', email: 'bob@example.net' },
    drive_id: 'family',
    written_by: 'drive',
    updated_at: at(1),
    ...extra,
    type
  })
  const world = () => {
    const t = setup()
    t.docs.addUser('owen', 'owen@example.net')
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner', owen: 'editor', bob: 'owner', mallory: 'reader' } })
    return t
  }

  it('a rename whose e-mail is not the one of the account of its instance changes nothing, and the name comes back', async () => {
    const t = world()
    await t.emit(DRIVE.fileUpdated, forged(DRIVE.fileUpdated))
    expect(t.docs.docs.get('D')!.title).toBe('D')
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'ensure', name: 'D.docs-note' })])
  })

  it('so does a trash, and a move between drives', async () => {
    const t = world()
    await t.emit(DRIVE.fileTrashed, forged(DRIVE.fileTrashed))
    expect(t.docs.docs.get('D')!.deleted).toBe(false)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'restore', fileId: 'p' })])
    await t.emit(DRIVE.fileMoved, forged(DRIVE.fileMoved, { from: { id: 'p', instance: OWEN, dir_id: 'a', drive_id: 'other' }, updated_at: at(2) }))
    expect(grantsOf(t, 'D')).toHaveLength(0)
  })

  it('a copy whose e-mail is not the one of the account of its instance is not made, and the file goes to the trash', async () => {
    const t = world()
    await t.emit(DRIVE.fileCopied, forged(DRIVE.fileCopied, { metadata: { externalId: 'D', externalCopyOf: 'o' } }))
    expect(t.docs.copies.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'p' })])
  })

  it('the client sends the instance of the author with her e-mail', async () => {
    const bodies: Record<string, unknown>[] = []
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async (_url: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response('{"id":"c","created":true}', { status: 200 }))) as unknown as typeof globalThis.fetch })
    await docs.applyGesture('D', { field: 'title', asOf: at(1), authorEmail: 'bob@example.net', authorInstance: 'bob.example.net', title: 'T' })
    await docs.copy('D', { key: 'k', sub: 'owen', authorEmail: 'bob@example.net', authorInstance: 'bob.example.net', title: 'T' })
    expect(bodies.map((b) => b['author_instance'])).toEqual(['bob.example.net', 'bob.example.net'])
  })
})

describe('the review of the second QA lot (30/11)', () => {
  it('the copy in the name of the owner that meets key_mismatch is refused: the file goes to the trash', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.docs.addDoc('OTHER', 'Other', { accesses: { alice: 'owner' } })
    t.docs.addGrant('S', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    // The key of file c1 already names a copy of another document, by alice
    await t.docs.copy('OTHER', { key: `${ACME}:c1`, sub: 'alice', title: 'Other' })
    // Nina has no account: the copy falls back to the name of alice, owner of S
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'S (copie).docs-note', metadata: { externalId: 'S', externalCopyOf: 'o' }, author: { instance: 'nina.example.net', email: 'nina@example.net' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })
})

describe('the third twake-qa run (01/12)', () => {
  // MOV-21: a refusal is final, retried it ended in the dead letter queue 14 minutes later
  it('a copy Docs forbids without an author goes to the trash at once', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.docs.copy = async () => {
      throw new DocsError(403, 'forbidden', 'forbidden', true)
    }
    await expect(t.emit(DRIVE.fileCopied, { id: 'c2', instance: ALICE, name: 'S (2).docs-note', metadata: { externalId: 'S', externalCopyOf: 'o' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })).resolves.toBeUndefined()
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c2' })])
  })

  // A 403 that is not Docs refusing (an ingress, a proxy, a firewall page) is no answer: retried, the copy untouched
  it('a 403 without the reason of Docs is thrown back and the copy is left alone', async () => {
    const t = setup()
    t.docs.addDoc('S', 'S', { accesses: { alice: 'owner' } })
    t.docs.copy = async () => {
      throw new DocsError(403, 'POST /copies/: 403 <html>Forbidden</html>')
    }
    await expect(t.emit(DRIVE.fileCopied, { id: 'c3', instance: ALICE, name: 'S (3).docs-note', metadata: { externalId: 'S', externalCopyOf: 'o' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })).rejects.toMatchObject({ status: 403 })
    expect(t.stack.sent).toEqual([])
  })
})

describe('the minors of the fuzz of 30/11 (06, 07, 09, 11)', () => {
  it('no command reaches an instance that is no host, whatever path sends it', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner' } })
    t.docs.people.get('alice')!.workplace_fqdn = 'https://alice.example.net'
    await t.emit(DOCS.documentTrashed, { id: 'D', title: 'Plan' })
    expect(t.stack.sent.map((c) => c.instance)).not.toContain('https://alice.example.net')
  })

  it('a date the stack could not read back never goes to Docs: the time of the event does', async () => {
    for (const timestamp of [1e15, '20260-10-29 11:51:39 UTC']) {
      const t = setup()
      const time = '2026-11-27T10:00:00.000Z'
      await t.routes(PLATFORM.settingsUpdated, { timestamp, payload: { email: 'bob@example.net', language: 'de' } }, time)
      expect(t.docs.people.get('bob')!.settingsAt, String(timestamp)).toBe(time)
    }
  })

  it('a name cut at 200 keeps no half character and no space before the suffix, and reads back the same', () => {
    for (const title of ['x'.repeat(199) + '😀', 'x'.repeat(198) + ' 😀', 'x'.repeat(199) + ' y']) {
      const name = pointerName(title, '.docs-note')
      expect(name, title).not.toMatch(/[\uD800-\uDBFF]\.docs-note$/)
      expect(name, title).not.toMatch(/\s\.docs-note$/)
      expect(pointerName(titleOf(name, '.docs-note'), '.docs-note')).toBe(name)
    }
  })

  it.each([' ', '\u0085', '\u0000.docs-note', 'a/b.docs-note'])('a refused move of a file named %j gives the pointer back under the title of its document', async (name) => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner', bob: 'reader' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ALICE, role: 'editor' })
    await t.emit(DRIVE.fileMoved, { id: 'p2', instance: BOB, name, metadata: { externalId: 'D', externalRole: 'reader' }, author: { instance: BOB, email: 'bob@example.net' }, written_by: 'drive', from: { id: 'p', instance: ALICE, dir_id: 'd', drive_id: 'team' }, updated_at: at(1) })
    const back = t.stack.sent.find((c) => c.op === 'ensure' && c.instance === ALICE)
    expect(back).toEqual(expect.objectContaining({ name: 'Plan.docs-note' }))
  })

  it('a language named like a property of every object maps to nothing, __proto__ included', () => {
    expect(buildLanguageMapper({})('__proto__')).toBe(null)
  })
})

describe('the date of a rename to the present title (fuzz of 30/11, 08)', () => {
  it('is kept, so that an older rename delivered after it changes nothing', async () => {
    const t = setup()
    t.docs.addDoc('B', 'Budget', { accesses: { alice: 'owner' } })
    const rename = (name: string, from: string, seconds: number) =>
      t.emit(DRIVE.fileUpdated, { id: 'b', instance: ALICE, name, metadata: { externalId: 'B', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', from: { id: 'b', instance: ALICE, name: from }, updated_at: at(seconds) })
    // At 5 s the pointer is named back to the title, delivered first; the rename of 2 s comes after
    await rename('Budget.docs-note', 'Old.docs-note', 5)
    await rename('Old.docs-note', 'Budget.docs-note', 2)
    expect(t.docs.docs.get('B')!.title).toBe('Budget')
  })
})

describe('the instance of a person in a command (fuzz of 30/11, 06)', () => {
  it('an instance that is no host is never sent to the stack, and the others are brought in step', async () => {
    for (const odd of ['https://bob.example.net', 'bob.example.net/x', 'bob example', ' ']) {
      const t = setup()
      t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner', bob: 'reader' } })
      t.docs.people.get('bob')!.workplace_fqdn = odd
      await t.pointers.reconcile([{ sub: 'bob', email: 'bob@example.net', instance: null }, { sub: 'alice', email: 'alice@example.net', instance: ALICE }], 'D')
      const instances = t.stack.sent.map((c) => c.instance)
      expect(instances, odd).toContain(ALICE)
      expect(instances.filter((i) => i !== ALICE), odd).toEqual([])
    }
  })

  it('a remove is not sent when its move back to another instance goes to no host: the pointer stays where it arrived', async () => {
    const t = setup()
    await t.pointers.send([
      { op: 'remove', instance: BOB, externalId: 'D', fileId: 'p2' },
      { op: 'ensure', instance: 'https://alice.example.net', externalId: 'D', name: 'Plan.docs-note', role: 'owner', dirId: 'd' }
    ])
    expect(t.stack.sent).toEqual([])
  })
})

describe('the pages of ldap-rest (fuzz of 30/11, 12)', () => {
  const directoryAnswering = (page: unknown) => {
    let calls = 0
    const fetch = (async () => {
      calls++
      if (calls > 50) throw new Error('the pages never end')
      return new Response(JSON.stringify(page), { status: 200 })
    }) as unknown as typeof globalThis.fetch
    return { directory: createDirectory({ ldapRestUrl: 'http://ldap', ldapRestHmac, fetch }), calls: () => calls }
  }

  it('a page without a number of pages ends the reading with a DirectoryError, never a loop', async () => {
    for (const pagination of [{ totalPages: 'two' }, {}, undefined]) {
      const d = directoryAnswering({ members: [{ mail: 'a@example.net' }], pagination })
      await expect(d.directory.groupMembers('acme', 'g')).rejects.toBeInstanceOf(DirectoryError)
      expect(d.calls()).toBe(1)
    }
  })

  it('a page whose members are no list is a DirectoryError', async () => {
    const d = directoryAnswering({ members: 'nope', pagination: { totalPages: 1 } })
    await expect(d.directory.groupMembers('acme', 'g')).rejects.toBeInstanceOf(DirectoryError)
  })

  it('a locator that answers no string locates nobody', async () => {
    const fetch = (async () => new Response(JSON.stringify({ workplaceFqdn: 42 }), { status: 200 })) as unknown as typeof globalThis.fetch
    const directory = createDirectory({ ldapRestUrl: 'http://ldap', ldapRestHmac, locatorUrl: 'http://locator', fetch })
    expect(await directory.locate('bob@example.net')).toBe(null)
  })
})

describe('the paths of the clients (fuzz of 30/11, 10 and 12-minor)', () => {
  const recording = () => {
    const urls: string[] = []
    const fetch = (async (url: string) => (urls.push(url), new Response('{"applied":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }))) as unknown as typeof globalThis.fetch
    return { urls, fetch }
  }

  it('a grant id is one segment of the path, never another route', async () => {
    const r = recording()
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: r.fetch })
    await docs.putGrantMembers('g?x=1#y/z', [], at(1))
    expect(r.urls).toEqual(['http://docs/twake/grants/g%3Fx%3D1%23y%2Fz/members/'])
  })

  it('an id "." or ".." is refused before any call', async () => {
    const r = recording()
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: r.fetch })
    for (const id of ['.', '..', '']) {
      await expect(docs.applyGesture(id, { field: 'title', asOf: at(1), title: 'T' })).rejects.toThrow()
      await expect(docs.putGrantMembers(id, [], at(1))).rejects.toThrow()
    }
    expect(r.urls).toEqual([])
  })

  it('an id of the directory is one segment of its path', async () => {
    const urls: string[] = []
    const fetch = (async (url: string) => (urls.push(url), new Response('{"members":[],"pagination":{"totalPages":1}}', { status: 200 }))) as unknown as typeof globalThis.fetch
    const directory = createDirectory({ ldapRestUrl: 'http://ldap', ldapRestHmac, fetch })
    await expect(directory.groupMembers('..', 'g')).rejects.toThrow()
    await expect(directory.groupMembers('acme', '.')).rejects.toThrow()
    await expect(directory.groupMembers('acme', '..')).rejects.toMatchObject({ name: 'MalformedEventError' })
    expect(urls).toEqual([])
  })
})

describe('the minors of the review of a86d5c5, and by_grant', () => {
  it('an access a grant took back is not brought in step again, person by person', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.accessDeleted, { document_id: 'D', sub: 'bob', email: 'bob@example.net', workplace_fqdn: BOB, managed: true, by_grant: true })
    expect(t.stack.sent).toEqual([])
  })

  // Story G3 on docs-drive: erin leaves a group that gives her many documents. The batch of the group
  // takes every pointer back by itself, after Docs has committed the change; the access.deleted that
  // follow, marked by_grant, have nothing left to do.
  it('a person who leaves a group loses every pointer it gave by the batch of the group alone (G3)', async () => {
    const t = setup()
    t.docs.addUser('erin', 'erin@example.net')
    t.directory.groups.set('acme/rh', [{ email: 'erin@example.net', sub: 'erin', workplaceFqdn: 'erin.example.net' }])
    const source = groupDocId('acme', 'rh')
    const docs = ['G1', 'G2', 'G3', 'G4']
    for (const id of docs) {
      t.docs.addDoc(id, id, { accesses: { alice: 'owner' } })
      const grantId = t.docs.addGrant(id, { source_kind: 'group', source_id: source, organization_id: 'acme', external_id: 'rh', role: 'reader' })
      await t.emit(DOCS.grantCreated, { document_id: id, grant_id: grantId, source_kind: 'group', source_id: source, organization_id: 'acme', external_id: 'rh', role: 'reader' })
    }
    expect(t.stack.names('erin.example.net')).toHaveLength(docs.length)
    await t.emit(PLATFORM.groupMemberRemoved, { organizationId: 'acme', id: 'rh', timestamp: '2099-01-01T00:00:00Z', members: [{ username: 'erin', email: 'erin@example.net' }] })
    expect(t.stack.names('erin.example.net')).toEqual([])
    const sent = t.stack.sent.length
    for (const id of docs) await t.emit(DOCS.accessDeleted, { document_id: id, sub: 'erin', email: 'erin@example.net', workplace_fqdn: 'erin.example.net', managed: true, by_grant: true })
    expect(t.stack.sent).toHaveLength(sent)
  })

  it('an id "." is a malformed event: dead lettered at once', async () => {
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async () => new Response('{}')) as unknown as typeof globalThis.fetch })
    await expect(docs.applyGesture('.', { field: 'title', asOf: at(1), title: 'T' })).rejects.toBeInstanceOf(MalformedEventError)
  })

  it('an instance named in unicode goes to the stack in punycode', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner' } })
    t.docs.people.get('alice')!.workplace_fqdn = 'café.example.net'
    await t.pointers.reconcile([{ sub: 'alice', email: 'alice@example.net', instance: null }], 'D')
    expect(t.stack.sent.map((c) => c.instance)).toEqual(['xn--caf-dma.example.net'])
  })
})

describe('a move Docs cannot prove yet, from end to end (review of a86d5c5)', () => {
  it('reaches Docs, is tried again while unproven, never takes the pointer back, then passes once the older move came', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'x', owner_instance: ACME, role: 'editor' })
    // Recent gestures: a move Docs cannot prove yet is tried again only while it is young
    const base = Date.now() - 5_000
    const move = (from: string, to: string, seconds: number) =>
      t.emit(DRIVE.fileMoved, { id: 'p', instance: ACME, name: 'D.docs-note', metadata: { externalId: 'D' }, drive_id: to, drive_name: to, from: { id: 'p', instance: ACME, dir_id: `${from}-root`, drive_id: from }, written_by: 'drive', updated_at: new Date(base + seconds * 1000).toISOString() })
    // t3 (y -> z) delivered before t1 (x -> y): nothing proves y yet
    await expect(move('y', 'z', 3)).rejects.toMatchObject({ status: 403, reason: 'unproven' })
    expect(t.docs.calls.filter((c) => c.startsWith('gesture:move'))).toHaveLength(1)
    expect(t.stack.sent.filter((c) => c.op === 'ensure')).toEqual([])
    await move('x', 'y', 1)
    await move('y', 'z', 3)
    expect(grantsOf(t, 'D').map((g) => g.source_id)).toEqual(['z'])
    expect(t.stack.sent.some((c) => 'dirId' in c && c.dirId === 'y-root')).toBe(false)
  })
})

describe('a move Docs cannot prove yet holds a slot of the queue ten seconds at most (reviews of a7a383b and 1cec1df)', () => {
  const unprovenMove = (t: ReturnType<typeof setup>, msAgo: number) =>
    t.emit(DRIVE.fileMoved, { id: 'p', instance: ACME, name: 'D.docs-note', metadata: { externalId: 'D' }, drive_id: 'z', drive_name: 'Z', from: { id: 'p', instance: ACME, dir_id: 'y-root', drive_id: 'y' }, written_by: 'drive', updated_at: new Date(Date.now() - msAgo).toISOString() })
  const world = () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    return t
  }

  it('a young one is tried again', async () => {
    const t = world()
    await expect(unprovenMove(t, 2_000)).rejects.toMatchObject({ reason: 'unproven' })
  })

  // The ten seconds count from the first try of the message, not from the gesture: a queue late by
  // minutes still gives the move its tries (review of 5543cbd)
  it('a gesture delivered late is tried for ten seconds from its first try, then given up without a grant', async () => {
    const start = Date.now()
    vi.useFakeTimers({ now: start, toFake: ['Date'] })
    try {
      const t = world()
      const gesture = new Date(start - 300_000).toISOString()
      const move = () => t.emit(DRIVE.fileMoved, { id: 'p', instance: ACME, name: 'D.docs-note', metadata: { externalId: 'D' }, drive_id: 'z', drive_name: 'Z', from: { id: 'p', instance: ACME, dir_id: 'y-root', drive_id: 'y' }, written_by: 'drive', updated_at: gesture })
      await expect(move()).rejects.toMatchObject({ reason: 'unproven' })
      vi.setSystemTime(start + 5_000)
      await expect(move()).rejects.toMatchObject({ reason: 'unproven' })
      vi.setSystemTime(start + 11_000)
      await expect(move()).resolves.toBeUndefined()
      expect(grantsOf(t, 'D')).toEqual([])
      expect(t.stack.sent).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a move Docs cannot prove yet (review of b10fa28, case 1)', () => {
  it('is tried again: the client throws, it never says forbidden', async () => {
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async () => new Response('{"applied":false,"reason":"unproven"}', { status: 403, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof globalThis.fetch })
    await expect(docs.applyGesture('D', { field: 'move', asOf: at(3), left: 'drive-y' })).rejects.toMatchObject({ status: 403, reason: 'unproven' })
  })
})

describe('an author the stack names without an e-mail (review of #11, 30/11)', () => {
  const unnamed = { instance: BOB }
  it('is no malformed event: her trash is refused and the pointer comes back', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner', bob: 'owner' } })
    await t.emit(DRIVE.fileTrashed, { id: 'p', instance: ACME, name: 'Plan.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, author: unnamed, drive_id: 'team', trashed: true, updated_at: at(1) })
    expect(t.docs.docs.get('D')!.deleted).toBe(false)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'restore', fileId: 'p' })])
  })

  it('her copy is refused, and the file goes to the trash', async () => {
    const t = setup()
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'In (copie).docs-note', metadata: { externalId: 'IN', externalCopyOf: 'o' }, author: unnamed, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    expect(t.docs.copies.size).toBe(0)
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })
})

describe('the fuzz of 30/11', () => {
  it('a person named like a property of every object is no answer of Docs, and the others are brought in step', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner' } })
    for (const odd of ['constructor', 'toString', '__proto__']) {
      await t.pointers.reconcile([{ sub: null, email: odd, instance: ALICE }, { sub: 'alice', email: 'alice@example.net', instance: ALICE }], 'D')
    }
    expect(t.stack.sent.filter((c) => c.instance === ALICE && 'externalId' in c && c.externalId === 'D')).toHaveLength(3)
  })

  it('a file whose key names the copy of another document gives no grant, and goes to the trash', async () => {
    const t = setup()
    t.docs.addDoc('R', 'Restricted', { accesses: { alice: 'owner' } })
    t.docs.addDoc('IN', 'In', { accesses: { alice: 'owner' } })
    const grant = t.docs.addGrant('IN', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ACME, role: 'editor' })
    await t.docs.putGrantMembers(grant, [{ email: 'bob@example.net', workplace_fqdn: BOB }], at(0))
    // The file c1 of acme was copied from R first: its key names the copy of R
    await t.docs.copy('R', { key: `${ACME}:c1`, sub: 'alice', title: 'R' })
    const copyOfR = [...t.docs.docs.keys()].find((id) => id.startsWith('R-copy'))!
    await t.emit(DRIVE.fileCopied, { id: 'c1', instance: ACME, name: 'In (copie).docs-note', metadata: { externalId: 'IN', externalCopyOf: 'o' }, author: { instance: BOB, email: 'bob@example.net' }, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    expect(grantsOf(t, copyOfR)).toEqual([])
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'trash', fileId: 'c1' })])
  })

  it('a language named like a property of every object maps to nothing', () => {
    const map = buildLanguageMapper({})
    expect(map('constructor')).toBe(null)
    expect(map('toString-FR')).toBe(null)
    expect(map('fr')).toBe('fr-fr')
  })
})

describe('the QA run of 30/11', () => {
  it('the members of a drive grant that goes come without a sub, as Docs sends them, and get their pointers (MOV-07)', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.grantDeleted, { document_id: 'D', grant_id: 'g', source_kind: 'shared_drive', source_id: 'team', role: 'editor', members: [{ sub: '', email: 'alice@example.net', workplace_fqdn: ALICE }] })
    expect(t.stack.sent).toEqual(expect.arrayContaining([expect.objectContaining({ instance: ALICE, externalId: 'D' })]))
  })

  it('a person who leaves an access a grant posed is brought in step (MBR-11)', async () => {
    const t = setup()
    t.docs.addDoc('D', 'Plan', { accesses: { alice: 'owner' } })
    await t.emit(DOCS.accessDeleted, { document_id: 'D', sub: 'bob', email: 'bob@example.net', workplace_fqdn: BOB, managed: true })
    expect(t.stack.sent).toEqual(expect.arrayContaining([expect.objectContaining({ instance: BOB })]))
  })

  it('a rename to the bare suffix keeps the title, and the pointer gets its name back (REN-03)', async () => {
    const t = setup()
    t.docs.addDoc('B', 'Budget', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileUpdated, { id: 'b', instance: ALICE, name: '.docs-note', metadata: { externalId: 'B', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', from: { id: 'b', instance: ALICE, name: 'Budget.docs-note' }, updated_at: at(1) })
    expect(t.docs.docs.get('B')!.title).toBe('Budget')
    expect(t.stack.sent).toEqual([expect.objectContaining({ op: 'ensure', instance: ALICE, fileId: 'b', name: 'Budget.docs-note' })])
  })

  it('a rename to the bare suffix with no name before gives the default title', async () => {
    const t = setup()
    t.docs.addDoc('B', 'Budget', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileUpdated, { id: 'b', instance: ALICE, name: '.docs-note', metadata: { externalId: 'B', externalRole: 'owner' }, actor: { sub: 'alice' }, written_by: 'drive', updated_at: at(1) })
    expect(t.docs.docs.get('B')!.title).toBe('Sans titre')
  })
})

// The sub of the stack is the oidc_id of the instance, which Docs does not know: it finds the owner by her instance
describe('a gesture of the owner names her instance (dev, 10/12)', () => {
  const owner = { sub: 'alice-oidc', email: 'alice@example.net' }

  it('a move of the owner sends her instance and her e-mail, and Docs takes it', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    const apply = vi.spyOn(t.docs, 'applyGesture')
    await t.emit(DRIVE.fileMoved, { id: 'p', instance: ALICE, name: 'D.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, actor: owner, drive_id: 'team', drive_name: 'Team', written_by: 'drive', from: { id: 'p', instance: ALICE, dir_id: 'a' }, updated_at: at(1) })
    expect(apply).toHaveBeenCalledWith('D', expect.objectContaining({ field: 'move', sub: owner.sub, ownerInstance: ALICE, ownerEmail: owner.email }))
    expect(grantsOf(t, 'D')).toEqual([expect.objectContaining({ source_id: 'team' })])
  })

  // The stack names the owner of the instance the file leaves as the actor of a move to another instance
  it('a move of the owner to another instance names the instance it leaves', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    const apply = vi.spyOn(t.docs, 'applyGesture')
    await t.emit(DRIVE.fileMoved, { id: 'p2', instance: BOB, name: 'D.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, actor: owner, drive_id: 'team', drive_name: 'Team', written_by: 'drive', from: { id: 'p', instance: ALICE, dir_id: 'a', actor: owner }, updated_at: at(1) })
    expect(apply).toHaveBeenCalledWith('D', expect.objectContaining({ ownerInstance: ALICE, ownerEmail: owner.email }))
    expect(grantsOf(t, 'D')).toEqual([expect.objectContaining({ source_id: 'team', owner_instance: BOB })])
    expect(t.stack.sent.filter((c) => c.instance === ALICE)).toEqual([])
  })

  // The instance it leaves has no owner: the stack names the owner of the one it arrives in
  it('a move of the owner from an instance without an actor names the instance it arrives in', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { bob: 'owner' } })
    const apply = vi.spyOn(t.docs, 'applyGesture')
    const bob = { sub: 'bob-oidc', email: 'bob@example.net' }
    await t.emit(DRIVE.fileMoved, { id: 'p2', instance: BOB, name: 'D.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, actor: bob, drive_id: 'team', drive_name: 'Team', written_by: 'drive', from: { id: 'p', instance: ACME, dir_id: 'a' }, updated_at: at(1) })
    expect(apply).toHaveBeenCalledWith('D', expect.objectContaining({ ownerInstance: BOB, ownerEmail: bob.email }))
    expect(grantsOf(t, 'D')).toEqual([expect.objectContaining({ source_id: 'team', owner_instance: BOB })])
  })

  it('a gesture of a member sends no owner', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner', bob: 'owner' } })
    const apply = vi.spyOn(t.docs, 'applyGesture')
    await t.emit(DRIVE.fileTrashed, { id: 'p', instance: ALICE, name: 'D.docs-note', metadata: { externalId: 'D', externalRole: 'owner' }, actor: owner, author: { instance: BOB, email: 'bob@example.net' }, written_by: 'drive', updated_at: at(1) })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0]![1]).not.toHaveProperty('ownerInstance')
    expect(apply.mock.calls[0]![1]).not.toHaveProperty('ownerEmail')
  })

  it('a copy of the owner in a drive that holds the document sends her instance and her e-mail, and the copy is hers', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner', bob: 'owner' } })
    t.docs.addGrant('D', { source_kind: 'shared_drive', source_id: 'team', owner_instance: ALICE, role: 'editor' })
    const copy = vi.spyOn(t.docs, 'copy')
    await t.emit(DRIVE.fileCopied, { id: 'c', instance: ALICE, name: 'D (copie).docs-note', metadata: { externalId: 'D', externalCopyOf: 'o' }, actor: owner, drive_id: 'team', drive_name: 'Team', written_by: 'drive', updated_at: at(1) })
    expect(copy).toHaveBeenCalledWith('D', expect.objectContaining({ sub: owner.sub, ownerInstance: ALICE, ownerEmail: owner.email }))
    const made = [...t.docs.docs.keys()].find((id) => id.startsWith('D-copy'))!
    expect(t.docs.roleOf(made, 'alice')).toBe('owner')
    copy.mockClear()
    await t.emit(DRIVE.fileCopied, { id: 'c2', instance: ALICE, name: 'D (copie).docs-note', metadata: { externalId: 'D', externalCopyOf: 'o' }, actor: owner, author: { instance: BOB, email: 'bob@example.net' }, written_by: 'drive', updated_at: at(2) })
    expect(copy).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls[0]![1]).not.toHaveProperty('ownerInstance')
  })

  it('a copy of the owner in her own files is made', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileCopied, { id: 'c', instance: ALICE, name: 'D (copie).docs-note', metadata: { externalId: 'D', externalCopyOf: 'o' }, actor: owner, written_by: 'drive', updated_at: at(1) })
    expect([...t.docs.docs.keys()].filter((id) => id.startsWith('D-copy'))).toHaveLength(1)
    expect(t.stack.sent).not.toContainEqual(expect.objectContaining({ op: 'trash' }))
  })

  // The e-mail of the settings of the instance may not be the one Docs has from the SSO: only the instance names her
  it('a pointer the owner uploads by hand is brought in step, found by her instance whatever her e-mail', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    const read = vi.spyOn(t.docs, 'entryPoints')
    const renamed = { sub: owner.sub, email: 'alice.alias@example.org' }
    await t.emit(DRIVE.fileCreated, { id: 'u', instance: ALICE, name: 'D.docs-note', metadata: { externalId: 'D' }, actor: renamed, written_by: 'drive', updated_at: at(1) })
    expect(read).toHaveBeenCalledWith([], 'D', [ALICE])
    expect(t.stack.sent).toContainEqual(expect.objectContaining({ op: 'ensure', instance: ALICE, externalId: 'D' }))
  })

  it('a pointer uploaded by hand to a document its owner reads by its link alone is left as it is', async () => {
    const t = setup()
    t.docs.addDoc('OPEN', 'Open', { accesses: { bob: 'owner' }, link: true })
    await t.emit(DRIVE.fileCreated, { id: 'u', instance: ALICE, name: 'Open.docs-note', metadata: { externalId: 'OPEN' }, actor: { sub: owner.sub }, written_by: 'drive', updated_at: at(1) })
    expect(t.stack.sent).toEqual([])
  })

  it('the client asks the entry points of an instance apart from the people', async () => {
    const bodies: Record<string, unknown>[] = []
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async (_url: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response('{"results":{}}', { status: 200 }))) as unknown as typeof globalThis.fetch })
    await docs.entryPoints([], 'D', [ALICE])
    await docs.entryPoints(['bob'])
    expect(bodies).toEqual([{ instances: [ALICE], within: 'D' }, { people: ['bob'] }])
  })

  it('the client names the person by her instance as well as her sub', async () => {
    const headers: Headers[] = []
    // As fetch does: a header that is no Latin-1 throws
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async (_url: string, init: { headers: Record<string, string> }) => (headers.push(new Headers(init.headers)), new Response('{"id":"D","title":"D","user_role":"owner","deleted_at":null}', { status: 200 }))) as unknown as typeof globalThis.fetch })
    await docs.getDocument({ sub: owner.sub, instance: ALICE }, 'D')
    await docs.getDocument({ sub: owner.sub }, 'D')
    expect(headers.map((h) => [h.get('X-User-Sub'), h.get('X-User-Instance')])).toEqual([[owner.sub, ALICE], [owner.sub, null]])
  })

  // The e-mail of the settings of the instance is the person's to write: in a header, "a@例え.jp" makes fetch throw
  it('the e-mail of the owner never goes in a header', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    const read = vi.spyOn(t.docs, 'getDocument')
    await t.emit(DRIVE.fileCreated, { id: 'u', instance: ALICE, name: 'D.docs-note', metadata: { externalId: 'D' }, actor: { sub: owner.sub, email: 'a@例え.jp' }, written_by: 'drive', updated_at: at(1) })
    expect(read).toHaveBeenCalledWith({ sub: owner.sub, instance: ALICE }, 'D')
    expect(t.stack.sent).toContainEqual(expect.objectContaining({ op: 'ensure', instance: ALICE, externalId: 'D' }))
  })

  it('the client sends the instance and the e-mail of the owner with a gesture and a copy', async () => {
    const bodies: Record<string, unknown>[] = []
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch: (async (_url: string, init: { body: string }) => (bodies.push(JSON.parse(init.body)), new Response('{"id":"c","created":true}', { status: 200 }))) as unknown as typeof globalThis.fetch })
    await docs.applyGesture('D', { field: 'trash', asOf: at(1), sub: owner.sub, ownerInstance: ALICE, ownerEmail: owner.email })
    await docs.copy('D', { key: 'k', sub: owner.sub, title: 'T', ownerInstance: ALICE, ownerEmail: owner.email })
    expect(bodies.map((b) => [b['owner_instance'], b['owner_email']])).toEqual([[ALICE, owner.email], [ALICE, owner.email]])
  })
})

// Another app may write pointers in Drive too: the service commands nothing on them, whatever the gesture
describe('the pointers of another app are not the service’s', () => {
  const GRIST = 'application/vnd.twake.grist'
  const other = { instance: ALICE, name: 'Budget.grist', mime: GRIST, metadata: { externalId: 'G', externalRole: 'owner' }, actor: { sub: 'alice', email: 'alice@example.net' }, written_by: 'drive', updated_at: at(1) }

  it('a copy of one in her own files is left alone', async () => {
    const t = setup()
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner' } })
    await t.emit(DRIVE.fileCopied, { ...other, id: 'c', metadata: { ...other.metadata, externalCopyOf: 'o' } })
    expect(t.stack.sent).toEqual([])
    expect(t.docs.calls).toEqual([])
  })

  it('a pointer of Docs, named by its type, is still handled', async () => {
    const t = setup()
    t.docs.addDoc('D', 'D', { accesses: { alice: 'owner' } })
    const docs = { ...other, name: 'D.docs-note', mime: 'application/vnd.twake.docs', metadata: { externalId: 'D', externalRole: 'owner' } }
    await t.emit(DRIVE.fileTrashed, { ...docs, id: 'p' })
    expect(t.docs.docs.get('D')!.deleted).toBe(true)
    await t.emit(DRIVE.fileCopied, { ...docs, id: 'c', name: 'D (copie).docs-note', metadata: { externalId: 'D', externalCopyOf: 'o' }, updated_at: at(2) })
    expect(t.docs.copies.size).toBe(1)
  })

  it.each([DRIVE.fileCreated, DRIVE.fileUpdated, DRIVE.fileTrashed, DRIVE.fileRestored, DRIVE.fileMoved])('%s of one changes nothing', async (type) => {
    const t = setup()
    t.docs.addDoc('G', 'G', { accesses: { alice: 'owner' } })
    await t.emit(type, { ...other, id: 'p', drive_id: 'team', from: { id: 'p', instance: BOB, dir_id: 'a', actor: { sub: 'bob' } } })
    expect(t.stack.sent).toEqual([])
    expect(t.docs.calls).toEqual([])
  })
})

describe('a new e-mail from the directory', () => {
  const NEW = 'bob.new@example.net'
  const newMail = (extra: object = {}) => ({ organizationId: 'acme', username: 'bob', email: NEW, previousEmail: 'bob@example.net', timestamp: at(1), ...extra })

  it('moves the person in Docs to the new e-mail, at the date of the event', async () => {
    const t = setup()
    const change = vi.spyOn(t.docs, 'changeEmail')
    await t.emit(PLATFORM.memberUpdated, newMail())
    expect(change).toHaveBeenCalledWith({ previousEmail: 'bob@example.net', email: NEW, asOf: at(1) })
    expect(t.docs.people.get('bob')?.email).toBe(NEW)
  })

  it('the people whose access changed get their pointers', async () => {
    const t = setup()
    const bob = { sub: 'bob', email: NEW, workplace_fqdn: BOB, role: 'editor' as const }
    vi.spyOn(t.docs, 'changeEmail').mockResolvedValue({ changed: true, documents: [{ document_id: 'D', member_count: 1, changed: [bob], removed: [] }] })
    const reconcile = vi.spyOn(t.pointers, 'reconcile')
    await t.emit(PLATFORM.memberUpdated, newMail())
    expect(reconcile).toHaveBeenCalledWith([expect.objectContaining({ email: NEW })])
  })

  it('a message without the previous e-mail, or for a removed mail, changes nothing', async () => {
    const t = setup()
    await t.emit(PLATFORM.memberUpdated, newMail({ previousEmail: undefined, displayName: 'Bob' }))
    await t.emit(PLATFORM.memberUpdated, newMail({ email: '' }))
    expect(t.docs.calls).toEqual([])
  })

  it('a new mail without a date it can read is malformed: only its date orders it against the others', async () => {
    const t = setup()
    for (const timestamp of [undefined, 'yesterday']) {
      await expect(t.emit(PLATFORM.memberUpdated, newMail({ timestamp }))).rejects.toBeInstanceOf(MalformedEventError)
    }
    expect(t.docs.calls).toEqual([])
  })

  it('two accounts, one on each e-mail, go to the dead letter queue and are not merged', async () => {
    const t = setup()
    t.docs.addUser('bob-again', NEW)
    await expect(t.emit(PLATFORM.memberUpdated, newMail())).rejects.toBeInstanceOf(DeadLetterError)
    expect([t.docs.people.get('bob')?.email, t.docs.people.get('bob-again')?.email]).toEqual(['bob@example.net', NEW])
  })

  it('the client posts the change to the twake app', async () => {
    const sent: { url: string; body: unknown }[] = []
    const fetch = (async (url: string, init: RequestInit) => (sent.push({ url, body: JSON.parse(init.body as string) }), new Response('{"changed":true,"documents":[]}', { status: 200 }))) as unknown as typeof globalThis.fetch
    const docs = createDocsClient({ baseUrl: 'http://docs', token: 't', fetch })
    expect(await docs.changeEmail({ previousEmail: 'bob@example.net', email: NEW, asOf: at(1) })).toEqual({ changed: true, documents: [] })
    expect(sent).toEqual([{ url: 'http://docs/twake/users/email/', body: { previous_email: 'bob@example.net', email: NEW, as_of: at(1) } }])
  })
})
