import { MalformedEventError } from '../events/envelope.ts'

/**
 * An id put in the path of a call, as one segment: encoded, and never "." or
 * "..", which the parsing of the URL would drop and so reach another route
 * with the token of the service.
 */
export const segment = (id: string): string => {
  // Malformed, not failed: the same message will never pass, it goes to the dead letter queue at once
  if (id === '' || id === '.' || id === '..') throw new MalformedEventError(`invalid id in a path: ${JSON.stringify(id)}`)
  return encodeURIComponent(id)
}
