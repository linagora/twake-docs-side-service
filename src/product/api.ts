import type { DocSummary, Docs, DocumentInfo, EntryPoints, Grant, MembersReport, Person, Role } from './port.ts'
import { DocsError } from './port.ts'

interface ApiDocument {
  id: string
  title: string | null
  user_role: Role | null
  deleted_at: string | null
}

interface Page<T> {
  results: T[]
  next: string | null
}

/** The admin routes name the document of a grant `document`, the events `document_id`. */
const toGrant = (g: Grant & { document?: string }): Grant => ({ ...g, document_id: g.document_id ?? g.document ?? '' })

/** The Docs backend, through the admin routes of its twake app and its API on behalf of a person. */
export const createDocsClient = (options: {
  baseUrl: string
  token: string
  fetch?: typeof fetch
  timeoutMs?: number
}): Docs => {
  const base = options.baseUrl.replace(/\/$/, '')
  const doFetch = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 30_000

  const call = async <T>(method: string, path: string, body?: unknown, sub?: string): Promise<T> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.token}`,
      Accept: 'application/json'
    }
    if (sub) headers['X-User-Sub'] = sub
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await doFetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new DocsError(response.status, `${method} ${path}: ${response.status} ${text}`)
    }
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  }

  const api = (path: string) => `/api/v1.0${path}`
  const admin = (path: string) => `/twake${path}`

  /** Every page of a paginated admin route; Docs gives an absolute next URL. */
  const all = async <T>(path: string): Promise<T[]> => {
    const results: T[] = []
    let next: string | null = path
    while (next) {
      const page: Page<T> = await call<Page<T>>('GET', next)
      results.push(...page.results)
      next = page.next ? new URL(page.next).pathname + new URL(page.next).search : null
    }
    return results
  }

  return {
    async entryPoints(subs, within) {
      const body: { people: string[]; within?: string } = { people: subs }
      if (within) body.within = within
      const { results } = await call<{ results: Record<string, EntryPoints> }>('POST', admin('/entry-points/'), body)
      return results
    },
    async document(id) {
      const info = await call<DocumentInfo>('GET', admin(`/documents/${id}/`))
      return { ...info, grants: info.grants.map(toGrant) }
    },
    async grants(source) {
      const query = source ? `&source_kind=${encodeURIComponent(source.kind)}&source_id=${encodeURIComponent(source.id)}` : ''
      return (await all<Grant>(admin(`/grants/?page_size=200${query}`))).map(toGrant)
    },
    users: () => all<Person>(admin('/users/?page_size=200')),
    putGrantMembers: (grantId, members, asOf) =>
      call<MembersReport>('PUT', admin(`/grants/${grantId}/members/`), { members, as_of: asOf }),
    async postGrantMembers(source, change, at) {
      const { documents } = await call<{ documents: MembersReport[] }>('POST', admin('/grants/members/'), {
        source_kind: source.kind,
        source_id: source.id,
        add: change.add,
        remove: change.remove,
        at
      })
      return documents
    },
    ensureDriveGrant: (docId, grant) =>
      call('POST', admin(`/documents/${docId}/grants/`), {
        source_kind: 'shared_drive',
        source_id: grant.sourceId,
        name: grant.name,
        owner_instance: grant.ownerInstance,
        role: grant.role
      }),
    async deleteGrant(docId, grantId) {
      await call('DELETE', admin(`/documents/${docId}/grants/${grantId}/`))
    },
    ensureUser: (user) =>
      call('POST', admin('/users/'), {
        sub: user.sub,
        email: user.email,
        workplace_fqdn: user.workplaceFqdn,
        organization_id: user.organizationId
      }),
    async putUserSettings(settings) {
      try {
        return await call('PUT', admin('/users/settings/'), {
          email: settings.email,
          language: settings.language,
          timezone: settings.timezone,
          updated_at: settings.updatedAt
        })
      } catch (err) {
        if (err instanceof DocsError && err.status === 404) return { applied: false }
        throw err
      }
    },

    async getDocument(sub, id): Promise<DocSummary> {
      const d = await call<ApiDocument>('GET', api(`/documents/${id}/`), undefined, sub)
      return { id: d.id, title: d.title ?? '', userRole: d.user_role, deleted: d.deleted_at !== null }
    },
    async updateTitle(sub, id, title) {
      await call('PATCH', api(`/documents/${id}/`), { title }, sub)
    },
    async trash(sub, id) {
      await call('DELETE', api(`/documents/${id}/`), undefined, sub)
    },
    async restore(sub, id) {
      await call('POST', api(`/documents/${id}/restore/`), undefined, sub)
    },
    duplicate: (sub, id) => call('POST', api(`/documents/${id}/duplicate/`), { with_accesses: false }, sub),

    async gesture(documentId, field, asOf, record = false) {
      try {
        await call('POST', admin(`/documents/${documentId}/gestures/`), { field, as_of: asOf, ...(record ? { record } : {}) })
        return true
      } catch (err) {
        if (err instanceof DocsError && (err.status === 409 || err.status === 404)) return false
        throw err
      }
    },
    async copyOf(key) {
      try {
        return await call<{ id: string }>('POST', admin('/copies/'), { key })
      } catch (err) {
        if (err instanceof DocsError && err.status === 404) return null
        throw err
      }
    },
    async recordCopy(documentId, key) {
      await call('POST', admin(`/documents/${documentId}/gestures/`), { field: 'copied_from', key, record: true })
    }
  }
}
