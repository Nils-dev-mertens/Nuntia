/**
 * Recognising a lost backend connection.
 *
 * A loader or server function that cannot reach the backend throws whatever
 * the transport threw: a `TypeError: Failed to fetch` when the server itself
 * is unreachable, or the database driver's own error when the instance lost
 * its database. Both mean "the user is still here, the backend is not", and
 * the UI treats them as a connection problem rather than a bug.
 */

const CONNECTION_PATTERNS = [
  /failed to fetch/i,
  /fetch failed/i,
  /network ?error/i,
  /econnrefused|econnreset|etimedout|enetunreach|ehostunreach|epipe/i,
  /socket hang up/i,
  /bad gateway|service unavailable|gateway timeout/i,
  /\b502\b|\b503\b|\b504\b/,
  /connection (refused|lost|reset|timed out)/i,
  /database|backend|server unreachable/i,
]

export function isConnectionLossError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false)
    return true
  const message = error instanceof Error ? error.message : String(error)
  return CONNECTION_PATTERNS.some((pattern) => pattern.test(message))
}
