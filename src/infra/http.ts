import { createHash, timingSafeEqual } from 'node:crypto'
import Fastify from 'fastify'
import type { Logger } from 'pino'
import type { Directory } from '../directory/directory.ts'
import { MalformedEventError } from '../events/envelope.ts'

const digest = (value: string) => createHash('sha256').update(value).digest()

export const createHealthServer = (
  probes: { ready: () => boolean; live: () => boolean },
  logger: Logger,
  api: { token: string; directory: Pick<Directory, 'groupExists'> }
) => {
  // Docs takes ids of 255 characters, longer once encoded
  const server = Fastify({ loggerInstance: logger, disableRequestLogging: true, routerOptions: { maxParamLength: 1024 } })
  server.get('/health/live', async (_request, reply) =>
    probes.live() ? { status: 'ok' } : reply.code(503).send({ status: 'failing' })
  )
  server.get('/health/ready', async (_request, reply) =>
    probes.ready() ? { status: 'ok' } : reply.code(503).send({ status: 'failing' })
  )

  const expected = digest(`Bearer ${api.token}`)
  // Docs asks before it shares a document with a group: only this service holds the key of ldap-rest
  server.get<{ Params: { org: string; group: string } }>('/v1/organizations/:org/groups/:group/exists', async (request, reply) => {
    if (!timingSafeEqual(digest(request.headers.authorization ?? ''), expected)) return reply.code(401).send({ code: 'unauthorized' })
    try {
      return { exists: await api.directory.groupExists(request.params.org, request.params.group) }
    } catch (err) {
      // "", "." or "..": no group has such an id, as Docs reads it too
      if (err instanceof MalformedEventError) return { exists: false }
      // Neither yes nor no: a 404 here would read as an unknown group
      request.log.warn({ err }, 'ldap-rest gave no answer on a group')
      return reply.code(503).send({ code: 'directory_unavailable' })
    }
  })
  return server
}
