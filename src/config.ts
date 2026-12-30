import { z } from 'zod'

const positiveInt = z.coerce.number().int().positive()

/** Under the stack's 200 commands: a remove and its move back may add one to a batch */
export const MAX_BATCH_SIZE = 199
/** The batch size used: 200, accepted before, goes down to MAX_BATCH_SIZE */
export const batchSizeOf = (config: { BATCH_SIZE: number }) => Math.min(config.BATCH_SIZE, MAX_BATCH_SIZE)

const schema = z.object({
  RABBITMQ_URL: z.string().min(1),
  RABBITMQ_PREFETCH: positiveInt.default(4),

  /** Base URL of the Docs backend, reached directly, never through its front */
  DOCS_URL: z.string().url(),
  /** One of the SERVER_TO_SERVER_API_TOKENS of Docs */
  DOCS_TOKEN: z.string().min(1),

  /** ldap-rest, for the members of the organization groups (its API prefix included) */
  LDAP_REST_URL: z.string().url(),
  /** The HMAC service id and secret this service signs with, one entry of the HMAC credentials of ldap-rest, which trims them */
  LDAP_REST_HMAC_SERVICE_ID: z.string().trim().min(1),
  LDAP_REST_HMAC_SECRET: z.string().trim().min(1),
  /** The bearer token Docs presents on the routes of this service */
  API_TOKEN: z.string().trim().min(1),
  /** The workplace locator of common settings, for the instance of a person nobody else knows */
  LOCATOR_URL: z.string().url().optional(),
  LOCATOR_TOKEN: z.string().optional(),

  /** People per call to Docs, commands per message to the stack: used up to MAX_BATCH_SIZE */
  BATCH_SIZE: positiveInt.max(200).default(MAX_BATCH_SIZE),

  /** Slug written in the cozyMetadata of the pointers: our own writes */
  APP_SLUG: z.string().min(1).default('docs-side-service'),
  /** Suffix of the pointer files and their MIME type, the intent type of Drive */
  POINTER_SUFFIX: z.string().min(1).default('.docs-note'),
  POINTER_MIME: z.string().min(1).default('application/vnd.twake.docs'),
  /** Folder at the root of a Drive where the pointers of a person land */
  POINTER_FOLDER: z.string().min(1).default('Docs'),

  /** Workplace language codes to Docs ones, JSON object, over the defaults */
  LANGUAGE_MAP_OVERRIDES: z.string().default('{}'),

  /**
   * The resynchronisation runs this long after startup, then at this interval; 0 disables it. Off by default: every
   * replica would run its own pass, the night pass belongs to a scheduled job (RESYNC_ONCE)
   */
  RESYNC_START_DELAY_SECONDS: z.coerce.number().int().nonnegative().default(0),
  RESYNC_INTERVAL_SECONDS: z.coerce.number().int().nonnegative().default(24 * 3600),
  /**
   * Run one resynchronisation, then exit, without consuming events: the job of
   * a scheduler, so that it runs once whatever the number of replicas
   */
  RESYNC_ONCE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  HEALTH_PORT: positiveInt.default(8080)
})

export type Config = z.infer<typeof schema>

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const result = schema.safeParse(env)
  if (!result.success) {
    const keys = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
    throw new Error(`invalid environment:\n${keys.join('\n')}`)
  }
  return result.data
}
