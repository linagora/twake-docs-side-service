/** Where the people of a group and the instance of a person are read. */

import { createHmac } from 'node:crypto'
import { segment } from '../infra/segment.ts'

export interface DirectoryMember {
  email: string
  sub: string | null
  workplaceFqdn: string | null
}

export interface Directory {
  /** Every member of an organization group, from ldap-rest */
  groupMembers(organizationId: string, groupId: string): Promise<DirectoryMember[]>
  /** Whether the group lies in the organization: ldap-rest answers 404 for a group of another one, 410 for an organization deleted */
  groupExists(organizationId: string, groupId: string): Promise<boolean>
  /** The instance of a person, from the workplace locator; null when unknown */
  locate(email: string): Promise<string | null>
}

export class DirectoryError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'DirectoryError'
  }
}

interface MembersPage {
  members?: { uid?: unknown; mail?: string | string[]; workplaceFqdn?: unknown }[]
  pagination?: { totalPages?: unknown }
}

/** 1 000 members a page: a group of a million people, far beyond any organization */
const MAX_PAGES = 1000

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

/**
 * The Authorization of a GET to ldap-rest, signed as its auth/hmac plugin
 * checks it: the path it signs is the one it receives, API prefix and query
 * included, and a GET has no body to hash.
 */
const signHmac = (url: string, hmac: { serviceId: string; secret: string }): string => {
  const { pathname, search } = new URL(url)
  const now = Date.now()
  const signature = createHmac('sha256', hmac.secret).update(`GET|${pathname}${search}|${now}|`).digest('hex')
  return `HMAC-SHA256 ${hmac.serviceId}:${now}:${signature}`
}

export const createDirectory = (options: {
  ldapRestUrl: string
  ldapRestHmac: { serviceId: string; secret: string }
  locatorUrl?: string
  locatorToken?: string
  fetch?: typeof fetch
  timeoutMs?: number
}): Directory => {
  const doFetch = options.fetch ?? fetch
  const get = async <T>(url: string, authorization: string, timeoutMs = options.timeoutMs ?? 30_000): Promise<T | null> => {
    const response = await doFetch(url, {
      headers: { Authorization: authorization, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (response.status === 404) return null
    if (!response.ok) throw new DirectoryError(response.status, `GET ${url}: ${response.status}`)
    return (await response.json()) as T
  }
  const ldap = options.ldapRestUrl.replace(/\/$/, '')

  return {
    async groupMembers(org, groupId) {
      const members: DirectoryMember[] = []
      for (let page = 1; page <= MAX_PAGES; page++) {
        const url = `${ldap}/v1/organizations/${segment(org)}/groups/${segment(groupId)}/members?limit=1000&page=${page}`
        const res = await get<MembersPage>(url, signHmac(url, options.ldapRestHmac))
        // A missing group is not an empty one: a wrong URL would empty every grant of every group
        if (!res) throw new DirectoryError(404, `GET members of ${org}/${groupId}: 404`)
        // A page that says no number of pages would never end the reading
        const total = res.pagination?.totalPages
        if (!Array.isArray(res.members) || typeof total !== 'number' || !Number.isInteger(total)) throw new DirectoryError(502, `GET members of ${org}/${groupId}: not a page of members`)
        for (const m of res.members) {
          const email = typeof m?.mail === 'string' || Array.isArray(m?.mail) ? first(m.mail) : undefined
          if (typeof email === 'string' && email) members.push({ email: email.toLowerCase(), sub: typeof m.uid === 'string' ? m.uid : null, workplaceFqdn: typeof m.workplaceFqdn === 'string' ? m.workplaceFqdn : null })
        }
        if (page >= total) return members
      }
      throw new DirectoryError(502, `GET members of ${org}/${groupId}: more than ${MAX_PAGES} pages`)
    },
    async groupExists(org, groupId) {
      const url = `${ldap}/v1/organizations/${segment(org)}/groups/${segment(groupId)}`
      try {
        // Docs gives up after 10 s
        return (await get<unknown>(url, signHmac(url, options.ldapRestHmac), 8_000)) !== null
      } catch (err) {
        if (err instanceof DirectoryError && err.status === 410) return false
        throw err
      }
    },
    async locate(email) {
      if (!options.locatorUrl) return null
      const url = `${options.locatorUrl.replace(/\/$/, '')}/api/admin/locator/${segment(email)}`
      const res = await get<{ workplaceFqdn?: unknown; workplace_fqdn?: unknown }>(url, `Bearer ${options.locatorToken ?? ''}`)
      const fqdn = res?.workplaceFqdn ?? res?.workplace_fqdn
      return typeof fqdn === 'string' && fqdn ? fqdn : null
    }
  }
}

export class FakeDirectory implements Directory {
  groups = new Map<string, DirectoryMember[]>()
  located = new Map<string, string>()
  calls: string[] = []

  async groupMembers(org: string, groupId: string) {
    this.calls.push(`members:${org}/${groupId}`)
    return this.groups.get(`${org}/${groupId}`) ?? []
  }

  async groupExists(org: string, groupId: string) {
    this.calls.push(`exists:${org}/${groupId}`)
    return this.groups.has(`${org}/${groupId}`)
  }

  async locate(email: string) {
    this.calls.push(`locate:${email}`)
    return this.located.get(email) ?? null
  }
}
