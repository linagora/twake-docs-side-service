import pino from 'pino'
import { batchSizeOf, loadConfig } from './config.ts'
import { createDirectory } from './directory/directory.ts'
import { createRouter } from './events/router.ts'
import { createConsumer } from './infra/consumer.ts'
import { createHealthServer } from './infra/http.ts'
import { docsRoutes } from './modules/docs-events.ts'
import { driveRoutes } from './modules/drive-events.ts'
import { refusalRoutes } from './modules/refusals.ts'
import { createGrants } from './modules/grants/grants.ts'
import { platformRoutes } from './modules/platform-events.ts'
import { createPointers } from './modules/pointers/reconcile.ts'
import { runOnce } from './modules/resync/once.ts'
import { createResync } from './modules/resync/resync.ts'
import { createDocsClient } from './product/api.ts'
import { createStack } from './stack/commands.ts'

const main = async () => {
  const config = loadConfig()
  const logger = pino({ level: config.LOG_LEVEL })
  const batchSize = batchSizeOf(config)
  if (batchSize < config.BATCH_SIZE) logger.warn({ configured: config.BATCH_SIZE, used: batchSize }, 'BATCH_SIZE is capped')
  const docs = createDocsClient({ baseUrl: config.DOCS_URL, token: config.DOCS_TOKEN })
  const directory = createDirectory({
    ldapRestUrl: config.LDAP_REST_URL,
    ldapRestHmac: { serviceId: config.LDAP_REST_HMAC_SERVICE_ID, secret: config.LDAP_REST_HMAC_SECRET },
    locatorUrl: config.LOCATOR_URL,
    locatorToken: config.LOCATOR_TOKEN
  })
  const options = {
    suffix: config.POINTER_SUFFIX,
    mime: config.POINTER_MIME,
    folder: config.POINTER_FOLDER,
    app: config.APP_SLUG,
    batchSize
  }

  // The consumer is also the publisher of the commands, and the routes need
  // the commands: the stack reaches the consumer through a late binding.
  let consumer: ReturnType<typeof createConsumer>
  const stack = createStack({
    publisher: { publish: (exchange, routingKey, message) => consumer.publish(exchange, routingKey, message) },
    app: options.app,
    mime: options.mime,
    folder: options.folder,
    batchSize: options.batchSize
  })
  const pointers = createPointers({ docs, stack, directory, options, logger })
  const grants = createGrants({ docs, stack, directory, pointers, logger })
  const routes = {
    ...docsRoutes({ docs, pointers, grants, directory, options, logger }),
    ...driveRoutes({ docs, pointers, options, logger }),
    ...refusalRoutes({ docs, pointers, options, logger }).routes,
    ...platformRoutes({
      docs,
      pointers,
      grants,
      languageOverrides: JSON.parse(config.LANGUAGE_MAP_OVERRIDES) as Record<string, string>,
      logger
    })
  }
  const router = createRouter(routes, logger, (type, outcome) => {
    if (outcome !== 'handled') logger.info({ type, outcome }, 'event outcome')
  })
  consumer = createConsumer(config, router, logger)
  const resync = createResync({ docs, pointers, grants, batchSize: options.batchSize, logger })
  if (config.RESYNC_ONCE) {
    process.exit(await runOnce({ resync, connection: consumer, logger }))
  }
  const health = createHealthServer({ ready: () => consumer.isReady(), live: () => true }, logger, { token: config.API_TOKEN, directory })
  await health.listen({ port: config.HEALTH_PORT, host: '::' })
  await consumer.start()

  // The net under lost events: once after the start, then every night
  const run = () => void resync.run().catch((err: unknown) => logger.error({ err }, 'resync failed'))
  const timers: NodeJS.Timeout[] = []
  if (config.RESYNC_START_DELAY_SECONDS > 0) {
    timers.push(
      setTimeout(() => {
        run()
        if (config.RESYNC_INTERVAL_SECONDS > 0) timers.push(setInterval(run, config.RESYNC_INTERVAL_SECONDS * 1000))
      }, config.RESYNC_START_DELAY_SECONDS * 1000)
    )
  }

  const shutdown = async () => {
    logger.info('stopping')
    for (const timer of timers) clearTimeout(timer)
    await consumer.stop()
    await health.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
