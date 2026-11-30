/** Where the people of a group and the instance of a person are read. */

import { segment } from '../infra/segment.ts'

export interface DirectoryMember {
  email: string
  sub: string | null
  workplaceFqdn: string | null
}

export interface Directory {
  /** Every member of an organization group, from ldap-rest */
  groupMembers(organizationId: string, groupId: string): Promise<DirectoryMember[]>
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
  members: { uid?: string; mail?: string | string[]; workplaceFqdn?: string }[]
  pagination: { totalPages: number }
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

export const createDirectory = (options: {
  ldapRestUrl: string
  ldapRestToken: string
  locatorUrl?: string
  locatorToken?: string
  fetch?: typeof fetch
  timeoutMs?: number
}): Directory => {
  const doFetch = options.fetch ?? fetch
  const get = async <T>(url: string, token: string): Promise<T | null> => {
    const response = await doFetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)
    })
    if (response.status === 404) return null
    if (!response.ok) throw new DirectoryError(response.status, `GET ${url}: ${response.status}`)
    return (await response.json()) as T
  }
  const ldap = options.ldapRestUrl.replace(/\/$/, '')

  return {
    async groupMembers(org, groupId) {
      const members: DirectoryMember[] = []
      for (let page = 1; ; page++) {
        const url = `${ldap}/v1/organizations/${segment(org)}/groups/${segment(groupId)}/members?limit=1000&page=${page}`
        const res = await get<MembersPage>(url, options.ldapRestToken)
        // A missing group is not an empty one: a wrong URL would empty every grant of every group
        if (!res) throw new DirectoryError(404, `GET members of ${org}/${groupId}: 404`)
        for (const m of res.members) {
          const email = first(m.mail)
          if (email) members.push({ email: email.toLowerCase(), sub: m.uid ?? null, workplaceFqdn: m.workplaceFqdn ?? null })
        }
        if (page >= res.pagination.totalPages) return members
      }
    },
    async locate(email) {
      if (!options.locatorUrl) return null
      const url = `${options.locatorUrl.replace(/\/$/, '')}/api/admin/locator/${segment(email)}`
      const res = await get<{ workplaceFqdn?: string; workplace_fqdn?: string }>(url, options.locatorToken ?? '')
      return res?.workplaceFqdn ?? res?.workplace_fqdn ?? null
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

  async locate(email: string) {
    this.calls.push(`locate:${email}`)
    return this.located.get(email) ?? null
  }
}
