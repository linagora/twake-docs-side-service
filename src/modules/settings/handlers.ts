import { z } from 'zod'
import { MalformedEventError, type Incoming } from '../../events/envelope.ts'
import type { Docs } from '../../product/port.ts'

/** `user.settings.updated` on the settings exchange, published by common settings. */
export const settingsUpdated = z.object({
  timestamp: z.union([z.number(), z.string()]).optional(),
  payload: z.object({
    email: z.string().email(),
    language: z.string().optional().nullable(),
    timezone: z.string().optional().nullable()
  })
})

/** Workplace language codes (ISO 639-1) to the languages of Docs. */
export const DEFAULT_LANGUAGE_MAP: Record<string, string> = {
  en: 'en-us',
  fr: 'fr-fr',
  de: 'de-de',
  nl: 'nl-nl',
  es: 'es-es'
}

export const buildLanguageMapper = (overrides: Record<string, string>) => {
  const map = { ...DEFAULT_LANGUAGE_MAP, ...overrides }
  return (language: string | null | undefined): string | null => {
    if (!language) return null
    const key = language.toLowerCase()
    return map[key] ?? map[key.split(/[-_]/)[0] ?? ''] ?? null
  }
}

export const handleSettingsUpdated =
  (deps: { docs: Docs; mapLanguage: (language: string | null | undefined) => string | null }) =>
  async (event: Incoming): Promise<void> => {
    const parsed = settingsUpdated.safeParse(event.payload)
    if (!parsed.success) {
      throw new MalformedEventError(`user.settings.updated: ${parsed.error.message}`)
    }
    const { email, language, timezone } = parsed.data.payload
    const docsLanguage = deps.mapLanguage(language)
    if (!docsLanguage && !timezone) return
    await deps.docs.putUserSettings({ email, language: docsLanguage, timezone: timezone ?? null })
  }
