import type { AccessSummary, Docs, DocSummary, ManagedAccess, ManagedAccessesReport, Role } from './port.ts'
import { DocsError } from './port.ts'

interface ApiDocument {
  id: string
  title: string | null
  user_role: Role | null
  depth: number
  deleted_at: string | null
}

const toSummary = (d: ApiDocument): DocSummary => ({
  id: d.id,
  title: d.title ?? '',
  userRole: d.user_role,
  depth: d.depth,
  deleted: d.deleted_at !== null
})

/** The Docs backend, through its API on behalf of a person and the admin routes of the twake app. */
export const createDocsClient = (options: {
  baseUrl: string
  token: string
  fetch?: typeof fetch
  timeoutMs?: number
}): Docs => {
  const base = options.baseUrl.replace(/\/$/, '')
  const doFetch = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 10_000

  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
    sub?: string
  ): Promise<T> => {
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

  return {
    async listEntryPoints(sub) {
      const results: DocSummary[] = []
      let next: string | null = api('/documents/?page_size=200')
      while (next) {
        const page: { results: ApiDocument[]; next: string | null } = await call(
          'GET',
          next,
          undefined,
          sub
        )
        results.push(...page.results.map(toSummary))
        // Docs gives an absolute next URL: keep its path and query only
        next = page.next ? new URL(page.next).pathname + new URL(page.next).search : null
      }
      return results
    },
    async listAccesses(sub, id) {
      const rows = await call<
        { user: { sub?: string; email?: string } | null; role: Role; document: { id: string } }[]
      >('GET', api(`/documents/${id}/accesses/`), undefined, sub)
      return rows.map(
        (r): AccessSummary => ({
          sub: r.user?.sub ?? null,
          email: r.user?.email ?? null,
          role: r.role,
          documentId: r.document.id
        })
      )
    },
    async getDocument(sub, id) {
      return toSummary(await call<ApiDocument>('GET', api(`/documents/${id}/`), undefined, sub))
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
    async duplicate(sub, id) {
      return call('POST', api(`/documents/${id}/duplicate/`), { with_accesses: false }, sub)
    },
    async ensureUser(user) {
      return call('POST', admin('/users/'), {
        sub: user.sub,
        email: user.email,
        full_name: user.fullName,
        language: user.language
      })
    },
    async putUserSettings(settings) {
      try {
        return await call('PUT', admin('/users/settings/'), settings)
      } catch (err) {
        if (err instanceof DocsError && err.status === 404) return { applied: false }
        throw err
      }
    },
    async putManagedAccesses(docId, accesses: ManagedAccess[]) {
      return call<ManagedAccessesReport>('PUT', admin(`/documents/${docId}/managed-accesses/`), {
        accesses
      })
    },
    async ensureSharedDriveGrant(docId, grant) {
      return call('POST', admin(`/documents/${docId}/grants/`), {
        source_id: grant.sourceId,
        name: grant.name,
        role: grant.role,
        member_count: grant.memberCount
      })
    },
    async deleteGrant(docId, grantId) {
      await call('DELETE', admin(`/documents/${docId}/grants/${grantId}/`))
    },
    async patchGrant(grantId, patch) {
      await call('PATCH', admin(`/grants/${grantId}/`), { member_count: patch.memberCount })
    }
  }
}
