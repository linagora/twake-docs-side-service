import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
import { z } from 'zod'
import type { Directory } from '../../directory/directory.ts'
import type { Docs, Grant, Member, MembersReport, Person } from '../../product/port.ts'
import { DocsError } from '../../product/port.ts'
import type { Stack } from '../../stack/port.ts'
import type { Pointers, Who } from '../pointers/reconcile.ts'

/**
 * The id the stack gives a group of the organization in its suggestions, and
 * which a grant keeps as source_id: `GroupDocID` of cozy-stack.
 */
export const groupDocId = (orgId: string, externalId: string): string =>
  'b2b-group-' + createHash('sha256').update(`${orgId.trim()}\0${externalId.trim()}`).digest('hex').slice(0, 32)

export const hostOf = (instance: string): string => instance.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase()

const who = (p: Person): Who => ({ sub: p.sub, email: p.email, instance: p.workplace_fqdn ?? null })

/** The people whose access a members change touched. */
export const touched = (reports: MembersReport[]): Who[] => reports.flatMap((r) => [...r.changed, ...r.removed]).map(who)

export const stateMember = z.object({ member: z.string().min(1), email: z.string().optional(), read_only: z.boolean().optional(), status: z.string().optional() })
/** Invited by e-mail, pending or revoked: no instance yet, and no access to give */
const notYetMember = z.object({ member: z.literal('').optional(), status: z.string().refine((s) => s !== 'ready' && s !== 'owner') })
type StateMember = z.infer<typeof stateMember>

/**
 * The members of a drive as its owner names them, in sharing.drive.state and in a move into the drive. The full
 * list: a member left out would lose the document, so only one not yet in the drive may be.
 */
export const driveMemberList = z.array(z.union([stateMember, notYetMember])).transform((all) => all.filter((m): m is StateMember => !!m.member))

/** The members of a drive Docs gives the documents of the drive to: the owner too, she sees them there */
export const docsMembersOf = (members: StateMember[]): Member[] => {
  const byKey = new Map<string, Member>()
  for (const m of members) {
    if (m.status !== 'ready' && m.status !== 'owner') continue
    const email = m.email?.toLowerCase()
    const member: Member = { ...(email ? { email } : {}), workplace_fqdn: hostOf(m.member), read_only: m.read_only ?? false }
    // One member per e-mail, or per instance without one: two entries of one person keep the write, whatever their order
    const key = email || `instance:${member.workplace_fqdn}`
    if (!byKey.has(key) || !member.read_only) byKey.set(key, member)
  }
  return [...byKey.values()]
}

export const membersWho = (members: Member[]): Who[] => members.map((m) => ({ sub: null, email: m.email, instance: m.workplace_fqdn }))

/** A shared drive as its owner holds it: the data of a sharing.drive.state event. */
export interface DriveState {
  sharing_id: string
  members: StateMember[]
  at: string
  ended?: boolean
  org_drive?: boolean
  /** The owner of an ended drive of a person, who keeps its documents */
  owner?: StateMember
}

export interface Grants {
  /** Reads the members of a group grant at its source, gives them to Docs, and brings the pointers of those touched; asks for the state of a drive grant */
  sync(grant: Grant): Promise<void>
  /** Gives the members a drive has now to each grant on it, and brings the pointers of those touched */
  driveState(state: DriveState): Promise<void>
}

export const createGrants = (deps: { docs: Docs; stack: Stack; directory: Directory; pointers: Pointers; logger: Logger }): Grants => {
  const { docs, stack, directory, pointers, logger } = deps

  const putMembers = async (grant: Grant, members: Member[], asOf: string) => {
    let report: MembersReport
    try {
      report = await docs.putGrantMembers(grant.id, members, asOf)
    } catch (err) {
      // A newer read was applied meanwhile, or the grant is gone: nothing to do
      if (err instanceof DocsError && (err.status === 409 || err.status === 404)) return
      throw err
    }
    await pointers.reconcile(touched([report]), grant.document_id)
  }

  const sync = async (grant: Grant) => {
    if (grant.source_kind === 'shared_drive') {
      // Without its instance the drive cannot be asked: its members are unknown, not none
      if (!grant.owner_instance) {
        logger.warn({ grantId: grant.id }, 'a drive grant without its instance: members unknown')
        return
      }
      await stack.describe(grant.owner_instance, grant.source_id)
      return
    }
    if (grant.source_kind !== 'group') return
    if (!grant.organization_id || !grant.external_id) {
      logger.warn({ grantId: grant.id }, 'a group grant without its directory entry: members unknown')
      return
    }
    const asOf = new Date().toISOString()
    const members = (await directory.groupMembers(grant.organization_id, grant.external_id)).map((m) => ({
      email: m.email,
      sub: m.sub,
      workplace_fqdn: m.workplaceFqdn
    }))
    await putMembers(grant, members, asOf)
  }

  const driveState = async (state: DriveState) => {
    const members = docsMembersOf(state.members)
    // Anywhere else than in an ended drive of a person, an owner named apart is no part of the contract
    const [owner] = docsMembersOf(state.ended && !state.org_drive && state.owner ? [state.owner] : [])
    // Docs reports only the documents whose members the state changes
    const reports = await docs.putSourceMembers({ kind: 'shared_drive', id: state.sharing_id }, members, state.at, owner)
    // The owner of an ended drive holds its documents by herself: her pointers are personal ones again
    const people = membersWho(owner ? [...members, owner] : members)
    // A member holding a personal pointer of a reported document sees it in the drive now (S2), touched or not. No
    // full sync of the members: it would race the copies they make meanwhile
    for (const report of reports) {
      const changed = touched([report])
      const emails = new Set(changed.map((p) => p.email?.toLowerCase()))
      // A member without an e-mail is matched by their instance: the report names them with the e-mail of their account
      const hosts = new Set(changed.map((p) => hostOf(p.instance ?? '')))
      await pointers.reconcile([...changed, ...people.filter((p) => (p.email ? !emails.has(p.email) : !hosts.has(hostOf(p.instance!))))], report.document_id)
    }
  }

  return { sync, driveState }
}
