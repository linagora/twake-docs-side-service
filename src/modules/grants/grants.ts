import { createHash } from 'node:crypto'
import type { Logger } from 'pino'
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

export const hostOf = (instance: string): string => instance.replace(/^https?:\/\//, '').replace(/\/$/, '')

const who = (p: Person): Who => ({ sub: p.sub, email: p.email, instance: p.workplace_fqdn ?? null })

/** The people whose access a members change touched. */
export const touched = (reports: MembersReport[]): Who[] => reports.flatMap((r) => [...r.changed, ...r.removed]).map(who)

export interface Grants {
  /** Reads the members of a grant at its source, gives them to Docs, and brings the pointers of those touched */
  sync(grant: Grant): Promise<void>
}

export const createGrants = (deps: { docs: Docs; stack: Stack; directory: Directory; pointers: Pointers; logger: Logger }): Grants => {
  const { docs, stack, directory, pointers, logger } = deps

  const sync = async (grant: Grant) => {
    const asOf = new Date().toISOString()
    let members: Member[]
    let alsoReconcile: Who[] = []
    if (grant.source_kind === 'group') {
      if (!grant.organization_id || !grant.external_id) {
        logger.warn({ grantId: grant.id }, 'a group grant without its directory entry: members unknown')
        return
      }
      members = (await directory.groupMembers(grant.organization_id, grant.external_id)).map((m) => ({
        email: m.email,
        sub: m.sub,
        workplace_fqdn: m.workplaceFqdn
      }))
    } else if (grant.source_kind === 'shared_drive') {
      // Without its instance the drive cannot be read: its members are unknown, not none
      if (!grant.owner_instance) {
        logger.warn({ grantId: grant.id }, 'a drive grant without its instance: members unknown')
        return
      }
      const drive = await stack.drive(grant.owner_instance, grant.source_id)
      if (!drive) {
        logger.warn({ grantId: grant.id }, 'a drive grant whose drive the stack does not have: members unknown')
        return
      }
      members = drive.members
        .filter((m) => m.status === 'ready' && m.email)
        .map((m) => ({ email: m.email.toLowerCase(), workplace_fqdn: hostOf(m.instance), read_only: m.readOnly }))
      // A member already holding a personal pointer sees the document in the drive now (S2)
      alsoReconcile = members.map((m) => ({ sub: null, email: m.email, instance: m.workplace_fqdn }))
    } else {
      return
    }
    let report: MembersReport
    try {
      report = await docs.putGrantMembers(grant.id, members, asOf)
    } catch (err) {
      // A newer read was applied meanwhile, or the grant is gone: nothing to do
      if (err instanceof DocsError && (err.status === 409 || err.status === 404)) return
      throw err
    }
    await pointers.reconcile([...touched([report]), ...alsoReconcile], grant.document_id)
  }

  return { sync }
}
