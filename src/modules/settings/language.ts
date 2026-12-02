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
    const base = key.split(/[-_]/)[0] ?? ''
    // A language like "constructor" would read a property of every object
    if (Object.hasOwn(map, key)) return map[key]!
    return Object.hasOwn(map, base) ? map[base]! : null
  }
}
