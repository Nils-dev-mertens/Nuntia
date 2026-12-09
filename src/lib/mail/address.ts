/**
 * Address-list handling for the send side and the composer.
 *
 * Pure and dependency-free (apart from the service-desk check), so the browser
 * bundle can import it without pulling in the parser or the database: the
 * recipient field splits and formats entries here, and the server parses the
 * same entries here, so what the user typed is what the provider receives.
 */

import { isServiceContact } from '#/lib/contacts/person.ts'

/**
 * One recipient: the address plus the display name the user gave it, if any.
 *
 * `name` is null for a bare address — the common case — and the providers only
 * see it through `formatRecipient`, so a nameless recipient never grows a fake
 * one on the wire.
 */
export type RecipientAddress = { email: string; name: string | null }

/**
 * Deliberately loose; the provider is the real authority on what it accepts.
 * Shared with the server's recipient validation so both sides refuse the same
 * strings.
 */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** RFC 5322's ceiling on one address. */
export const MAX_ADDRESS_LENGTH = 254

/**
 * A readable greeting name derived from an email address.
 *
 * Used only when no stored display name exists. The local part is the closest
 * thing to a name an address carries: `bob@example.com` becomes `bob`, and
 * `bob.stevens@example.com` becomes `bob stevens`. Casing is left alone because
 * the address is the only evidence available and inventing capitals would put
 * words in the user's mouth.
 */
export function nameFromAddress(address: string): string {
  const trimmed = address.trim()
  const local = trimmed.split('@')[0] ?? ''
  const words = local
    .split(/[._-]+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0)

  return words.length > 0 ? words.join(' ') : trimmed
}

/**
 * Split a header value into its entries on commas and semicolons — but never
 * inside `<...>` or a quoted name, so `Doe, John <j@x>` and `"Last, First"
 * <a@b>` stay one entry.
 */
export function splitAddressList(value: string): string[] {
  const out: string[] = []
  let current = ''
  let inQuotes = false
  let inAngles = false
  let escaped = false

  for (const ch of value) {
    if (inQuotes && escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inQuotes && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (!inQuotes) {
      if (ch === '<') inAngles = true
      else if (ch === '>') inAngles = false
      else if ((ch === ',' || ch === ';') && !inAngles) {
        out.push(current)
        current = ''
        continue
      }
    }
    current += ch
  }
  out.push(current)

  const pieces = out
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  // An unquoted name may itself contain a comma (`Doe, John <j@x>`), which the
  // scan above split because it sits before the `<`. Re-join a nameless piece
  // with the piece that completes its `<...>`.
  const merged: string[] = []
  for (const piece of pieces) {
    const previous = merged.at(-1)
    if (
      previous !== undefined &&
      !previous.includes('@') &&
      piece.includes('<')
    ) {
      merged[merged.length - 1] = `${previous}, ${piece}`
    } else {
      merged.push(piece)
    }
  }

  return merged
}

/**
 * Remove ASCII control characters (C0 and DEL).
 *
 * A display name carrying one can split a MIME header into extra lines —
 * `Evil\nBcc: x` would become a header of its own — so names are stripped
 * before they are parsed into a header and again before they are formatted
 * back out.
 */
export function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f]/g, '')
}

/** Strip the quotes and escapes of a quoted display name. */
function unquoteName(name: string): string {
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    return name.slice(1, -1).replace(/\\(.)/g, '$1')
  }
  return name
}

/**
 * Parse one entry into an address plus an optional name.
 *
 * Accepts a bare email and `Name <email>`, including a quoted name
 * (`"Last, First" <a@b>`, escapes included). The same rules as the send path's
 * validation apply to the address: the shared pattern and the 254-character
 * ceiling. Anything else — junk, an empty `<...>`, a name with raw angle
 * brackets or a control character — is null, so callers can refuse it with
 * their own sentence.
 */
export function parseRecipient(entry: string): RecipientAddress | null {
  const trimmed = entry.trim()
  if (!trimmed) return null

  let email = trimmed
  let name: string | null = null

  const open = trimmed.lastIndexOf('<')
  if (open !== -1) {
    if (!trimmed.endsWith('>')) return null
    email = trimmed.slice(open + 1, -1).trim()
    const rawName = unquoteName(trimmed.slice(0, open).trim())
    // A quoted name may contain anything but the unescaped quote; unquoted,
    // angle brackets would have broken the `<...>` split already. A control
    // character anywhere in the name is refused outright: it could not be
    // written back into a header without injecting one.
    if (rawName.includes('<') || rawName.includes('>')) return null
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(rawName)) return null
    name = rawName.length > 0 ? rawName : null
  }

  if (email.length > MAX_ADDRESS_LENGTH || !EMAIL_RE.test(email)) return null
  return { email, name }
}

/**
 * Format a recipient for an RFC 5322 header.
 *
 * A bare address when there is no name; `Name <email>` otherwise. A name with
 * specials — comma, quote, angle brackets, anything non-ASCII — is quoted and
 * its backslashes and quotes escaped, which is what keeps `"Last, First"` one
 * token instead of two addresses.
 */
export function formatRecipient(recipient: RecipientAddress): string {
  const email = recipient.email.trim()
  // Control characters never reach the header, quoted or not, whatever the
  // caller passed in.
  const name = stripControlChars(recipient.name ?? '').trim()
  if (!name) return email

  if (!/[<>",\\]/.test(name) && !/[^\x20-\x7e]/.test(name)) {
    return `${name} <${email}>`
  }

  const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}" <${email}>`
}

/**
 * The name to show for a recipient.
 *
 * A stored name wins. Otherwise a service desk (`info@`, `support@`, …) shows
 * its full address rather than its local part — "info" is not a name anyone
 * should be greeted by — and any other address falls back to the name read
 * from its local part.
 */
export function recipientDisplayName(
  email: string,
  storedName?: string | null,
): string {
  const stored = storedName?.trim()
  if (stored) return stored

  const address = email.trim()
  if (isServiceContact(address)) return address
  return nameFromAddress(address)
}
