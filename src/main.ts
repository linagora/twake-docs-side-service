import pino from 'pino'
import { loadConfig } from './config.ts'
import { connect, migrate } from './db.ts'
import { createRouter } from './events/router.ts'
import { PLATFORM } from './events/topology.ts'
import { createConsumer } from './infra/consumer.ts'
import { createHealthServer } from './infra/http.ts'
import { driveRoutes } from './modules/drives/handlers.ts'
import { createGrantSync } from './modules/grants/sync.ts'
import { groupRoutes } from './modules/groups/handlers.ts'
import { createEntryPoints } from './modules/pointers/entrypoints.ts'
import { pointerRoutes } from './modules/pointers/handlers.ts'
import { createResync } from './modules/resync/resync.ts'
import { buildLanguageMapper, handleSettingsUpdated } from './modules/settings/handlers.ts'
import { handleUserCreated } from './modules/users/handlers.ts'
import { createDocsClient } from './product/api.ts'
import { createCommands } from './stack/commands.ts'

const main = async () => {
  const config = loadConfig()
  const logger = pino({ level: config.LOG_LEVEL })
  const sql = connect(config.DATABASE_URL)
  await migrate(sql)
  const docs = createDocsClient({ baseUrl: config.DOCS_URL, token: config.DOCS_TOKEN })

  // The consumer is also the publisher of the commands; the routes need the
  // commands, so the router is wired through a late binding.
  let consumer: ReturnType<typeof createConsumer>
  const commands = createCommands({
    publish: (exchange, routingKey, message, options) => consumer.publish(exchange, routingKey, message, options)
  })
  const options = {
    suffix: config.POINTER_SUFFIX,
    mime: config.POINTER_MIME,
    folder: config.POINTER_FOLDER,
    app: config.APP_SLUG
  }
  const entryPoints = createEntryPoints({ sql, docs, commands, options, logger })
  const grants = createGrantSync({ sql, docs, logger })
  const mapLanguage = buildLanguageMapper(JSON.parse(config.LANGUAGE_MAP_OVERRIDES) as Record<string, string>)
  const routes = {
    ...pointerRoutes({ sql, docs, entryPoints, grants, options, logger }),
    ...groupRoutes({ sql, docs, grants }),
    ...driveRoutes({ sql, grants }),
    [PLATFORM.userCreated]: handleUserCreated({ sql, docs, entryPoints }),
    [PLATFORM.settingsUpdated]: handleSettingsUpdated({ docs, mapLanguage })
  }
  const router = createRouter(sql, routes, logger, (type, outcome) => {
    if (outcome !== 'handled') logger.info({ type, outcome }, 'event outcome')
  })
  consumer = createConsumer(config, router, logger)
  const health = createHealthServer({ ready: () => consumer.isReady(), live: () => true }, logger)
  await health.listen({ port: config.HEALTH_PORT, host: '::' })
  await consumer.start()

  // The net under lost events: once after the start, then every night
  const resync = createResync({ sql, entryPoints, grants, logger })
  const timers: NodeJS.Timeout[] = []
  if (config.RESYNC_START_DELAY_SECONDS > 0) {
    timers.push(
      setTimeout(() => {
        void resync.run().catch((err: unknown) => logger.error({ err }, 'resync failed'))
        if (config.RESYNC_INTERVAL_SECONDS > 0) {
          timers.push(
            setInterval(() => {
              void resync.run().catch((err: unknown) => logger.error({ err }, 'resync failed'))
            }, config.RESYNC_INTERVAL_SECONDS * 1000)
          )
        }
      }, config.RESYNC_START_DELAY_SECONDS * 1000)
    )
  }

  const shutdown = async () => {
    logger.info('stopping')
    for (const timer of timers) clearTimeout(timer)
    await consumer.stop()
    await health.close()
    await sql.end({ timeout: 5 })
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
