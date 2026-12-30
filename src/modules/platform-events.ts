import { DeadLetterError } from '@linagora/rabbitmq-client'
import { z } from 'zod'
import type { Logger } from 'pino'
import { MalformedEventError, type Incoming } from '../events/envelope.ts'
import type { Handler } from '../events/router.ts'
import { DRIVE, PLATFORM } from '../events/topology.ts'
import type { Docs, Member } from '../product/port.ts'
import { DocsError } from '../product/port.ts'
import { parse } from './docs-events.ts'
import { driveMemberList, groupDocId, hostOf, stateMember, touched, type Grants } from './grants/grants.ts'
import type { Pointers, Who } from './pointers/reconcile.ts'
import { buildLanguageMapper } from './settings/language.ts'

/** `user.created` on the auth exchange (ADR 057). */
const userCreated = z.object({
  twakeId: z.string().min(1),
  internalEmail: z.string().email(),
  workplaceFqdn: z.string().min(1),
  organizationId: z.string().optional(),
  // Not in the contract today (ADR 057): twakeId is the uid, the sub of the SSO
  sub: z.string().optional()
})

const settingsUpdated = z.object({
  timestamp: z.union([z.number(), z.string()]).optional(),
  payload: z.object({
    email: z.string().email(),
    language: z.string().optional().nullable(),
    timezone: z.string().optional().nullable()
  })
})

/** `b2b.member.updated` of ldap-rest: only the message of a new mail names the previous one */
const memberUpdated = z.object({
  timestamp: z.union([z.number(), z.string()]).optional(),
  email: z.string().optional(),
  previousEmail: z.string().optional()
})

const groupMember = z.object({ username: z.string().optional(), email: z.string().min(1), workplaceFqdn: z.string().optional() })

const group = z.object({
  timestamp: z.string().optional(),
  organizationId: z.string().min(1),
  id: z.string().min(1),
  members: z.array(groupMember).optional()
})

const driveMember = z.object({
  sharing_id: z.string().min(1),
  owner: z.boolean(),
  drive: z.boolean().optional(),
  member: z.string().optional(),
  email: z.string().optional(),
  read_only: z.boolean().optional(),
  status: z.string().optional()
})

/** The reply of the stack to drive.sharing.describe */
const driveState = z.object({
  sharing_id: z.string().min(1),
  members: driveMemberList,
  at: z.string().min(1),
  ended: z.boolean().optional(),
  org_drive: z.boolean().optional(),
  // Beside the empty members of an ended drive of a person
  owner: stateMember.optional()
})

/** A time of the event, for the guards of Docs: the platform gives seconds or a date. */
const dateOf = (value: string | number | undefined): string | null => {
  const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : value ? new Date(value) : null
  // A date past the year 9999 is written "+020260-…", which Docs cannot read
  if (date && !Number.isNaN(date.getTime()) && date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999) return date.toISOString()
  return null
}

/** The date of the message, else the time of the event stands for it */
const timeOf = (value: string | number | undefined, event: Incoming): string => dateOf(value) ?? event.time ?? new Date().toISOString()

export const platformRoutes = (deps: {
  docs: Docs
  pointers: Pointers
  grants: Grants
  languageOverrides: Record<string, string>
  logger: Logger
}): Record<string, Handler> => {
  const { docs, pointers, grants, logger } = deps
  const mapLanguage = buildLanguageMapper(deps.languageOverrides)

  /** Members added to or removed from every grant of a source, then their pointers. */
  const changeMembers = async (source: { kind: string; id: string }, change: { add: Member[]; remove: Member[] }, at: string, also: Who[] = []) => {
    const reports = await docs.postGrantMembers(source, change, at)
    await pointers.reconcile([...touched(reports), ...also])
  }

  const groupMembers = (members: z.infer<typeof groupMember>[] = []): Member[] =>
    members.map((m) => ({ email: m.email.toLowerCase(), sub: m.username ?? null, workplace_fqdn: m.workplaceFqdn ?? null }))

  const groupChanged = (kind: 'add' | 'remove') => async (event: Incoming) => {
    const g = parse(group, event)
    const members = groupMembers(g.members)
    const change = kind === 'add' ? { add: members, remove: [] } : { add: [], remove: members }
    await changeMembers({ kind: 'group', id: groupDocId(g.organizationId, g.id) }, change, timeOf(g.timestamp, event))
  }

  const driveMemberChanged = async (event: Incoming, removed: boolean) => {
    const m = parse(driveMember, event)
    // The owner's instance publishes the state of each member
    if (!m.drive || !m.owner) return
    const source = { kind: 'shared_drive', id: m.sharing_id }
    const at = timeOf(undefined, event)
    if (!m.email) {
      logger.warn({ sharingId: m.sharing_id }, 'a drive member without e-mail: skipped')
      return
    }
    if (!m.member) {
      // A person invited by e-mail who has not accepted has no instance yet: only she goes. The stack revokes a
      // drive member by member, so an event without an instance never means the whole drive.
      await changeMembers(source, { add: [], remove: [{ email: m.email.toLowerCase() }] }, at)
      return
    }
    const member: Member = { email: m.email.toLowerCase(), workplace_fqdn: hostOf(m.member), read_only: m.read_only ?? false }
    const gone = removed || m.status !== 'ready'
    const change = gone ? { add: [], remove: [member] } : { add: [member], remove: [] }
    // The member themself: a personal pointer goes once the drive shows the document (S2, S4)
    await changeMembers(source, change, at, [{ sub: null, email: member.email, instance: member.workplace_fqdn }])
  }

  return {
    [PLATFORM.userCreated]: async (event) => {
      const u = parse(userCreated, event)
      const sub = u.sub ?? u.twakeId
      try {
        await docs.ensureUser({ sub, email: u.internalEmail, workplaceFqdn: u.workplaceFqdn, organizationId: u.organizationId })
      } catch (err) {
        // Another sub holds the account: no retry will change that
        if (err instanceof DocsError && err.status === 409) {
          logger.warn({ sub }, 'user.created refused by Docs: the account its e-mail leads to has another sub; nothing was changed, sent to the dead letter queue. Do not change the links of e-mail changes by hand: what to do then is not decided yet')
          throw new DeadLetterError(err.message, { cause: err })
        }
        throw err
      }
      await pointers.reconcile([{ sub, email: u.internalEmail, instance: u.workplaceFqdn }])
    },
    [PLATFORM.settingsUpdated]: async (event) => {
      const s = parse(settingsUpdated, event)
      const language = mapLanguage(s.payload.language)
      if (!language && !s.payload.timezone) return
      await docs.putUserSettings({
        email: s.payload.email,
        language,
        timezone: s.payload.timezone ?? null,
        updatedAt: timeOf(s.timestamp, event)
      })
    },
    [PLATFORM.memberUpdated]: async (event) => {
      const m = parse(memberUpdated, event)
      // A removed mail leaves nothing to follow
      if (!m.previousEmail || !m.email) return
      // Only its date orders a change against the others: "now" could pass a later one
      const asOf = dateOf(m.timestamp)
      if (!asOf) throw new MalformedEventError(`${event.type}: a new mail without a readable timestamp`)
      const { documents } = await docs.changeEmail({ previousEmail: m.previousEmail, email: m.email, asOf }).catch((err: unknown) => {
        if (!(err instanceof DocsError) || err.status !== 409) throw err
        // Never merged by the service: the two accounts may belong to two people
        logger.warn({ type: event.type }, 'change of e-mail refused by Docs: two accounts hold the former and the new e-mail; sent to the dead letter queue. Check whose they are, and merge them only if they are one person. If they are two people, nothing was changed: leave the message in the dead letter queue and do not change the links of e-mail changes by hand, what to do then is not decided yet')
        throw new DeadLetterError(err.message, { cause: err })
      })
      await pointers.reconcile(touched(documents))
    },
    [PLATFORM.groupCreated]: groupChanged('add'),
    [PLATFORM.groupMemberAdded]: groupChanged('add'),
    [PLATFORM.groupMemberRemoved]: groupChanged('remove'),
    [PLATFORM.groupUpdated]: async () => {},
    [PLATFORM.groupDeleted]: async (event) => {
      const g = parse(group, event)
      // The line leaves the share dialog (G8); grant.deleted brings the pointers in step
      for (const grant of await docs.grants({ kind: 'group', id: groupDocId(g.organizationId, g.id) })) {
        await docs.deleteGrant(grant.document_id, grant.id).catch((err: unknown) => {
          if (!(err instanceof DocsError) || err.status !== 404) throw err
        })
      }
    },
    [DRIVE.memberAdded]: async (event) => driveMemberChanged(event, false),
    [DRIVE.memberUpdated]: async (event) => driveMemberChanged(event, false),
    [DRIVE.memberRemoved]: async (event) => driveMemberChanged(event, true),
    [DRIVE.driveState]: async (event) => {
      const s = parse(driveState, event)
      await grants.driveState({ ...s, at: timeOf(s.at, event) })
    }
  }
}
