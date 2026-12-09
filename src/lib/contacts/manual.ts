/**
 * Adding and renaming contacts by hand.
 *
 * The address book is otherwise learned from mail alone, so a person the user
 * has not written to yet cannot exist in it. These two functions are the user's
 * own writes: `createContact` files a new person (name, notes, tags) and
 * `updateContactName` renames one everywhere, and both mark what they wrote as
 * the user's, so a later automatic refresh never overwrites it.
 */

import { and, eq, inArray } from 'drizzle-orm'

import { db } from '#/db/index.ts'
import { contacts } from '#/db/schema.ts'
import { listAccounts } from '#/lib/auth/accounts.ts'
import { parseRecipient } from '#/lib/mail/address.ts'

import { getContactContext, saveContactContext } from './context.ts'
import { normaliseContactEmail } from './matching.ts'
import { normaliseContactTag, setContactTag } from './tags.ts'

/** A display name long enough for any real one, short enough for a header. */
export const CONTACT_NAME_MAX = 200

export type CreateContactInput = {
  email: string
  name?: string | null
  roleCompany?: string
  relationship?: string
  topics?: string
  currentWork?: string
  tags?: string[]
}

/** Control characters never belong in a name the UI renders. */
const CONTROL_CHARS_RE = /[\p{Cc}]/gu

/**
 * The raw name cleaned for validation: control characters become spaces (so
 * `Alex\tMorgan` stays two words), whitespace collapses, ends trim.
 */
function cleanName(value: string | null | undefined): string {
  return (value ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * A name as it will be stored: cleaned, and null when nothing is left. Null is
 * also the answer for input that was only ever whitespace; a name past the cap
 * is refused by the caller instead.
 */
export function normaliseContactName(
  value: string | null | undefined,
): string | null {
  const cleaned = cleanName(value)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * The address a contact is keyed by, or an error sentence.
 *
 * The same parser the send path uses, so `Name <a@b>` typed into a form field
 * is accepted here too and only its address is kept.
 */
export function parseContactEmail(
  raw: string,
): { email: string } | { error: string } {
  const parsed = parseRecipient(raw)
  const email = parsed ? normaliseContactEmail(parsed.email) : ''
  if (!email) return { error: `"${raw.trim()}" is not a valid email address.` }
  return { email }
}

/**
 * Add a contact by hand, or extend the one already stored for that address.
 *
 * The contacts row lands under the user's first mailbox, because a contact
 * belongs to a mailbox copy in this schema; the notes and tags are keyed by
 * address alone and so follow the person across mailboxes. Every write is
 * idempotent: a second call for the same address updates in place and never
 * duplicates a row or a tag. A name the user typed wins over one the mail
 * learned; a call without a name never erases the stored one.
 */
export async function createContact(
  userId: string,
  input: CreateContactInput,
): Promise<{ email: string } | { error: string }> {
  const owner = userId.trim().toLowerCase()
  if (!owner) return { error: 'You are not signed in.' }

  const parsed = parseContactEmail(input.email)
  if ('error' in parsed) return parsed
  const email = parsed.email

  const rawName = cleanName(input.name)
  if (rawName.length > CONTACT_NAME_MAX) {
    return {
      error: `A contact name is at most ${CONTACT_NAME_MAX} characters.`,
    }
  }
  const name = rawName.length > 0 ? rawName : null

  const accounts = await listAccounts(owner)
  if (accounts.length === 0) {
    return { error: 'Connect a mailbox before adding contacts.' }
  }
  const accountId = accounts[0].id

  const now = new Date()
  await db
    .insert(contacts)
    .values({ accountId, email, name, updatedAt: now })
    .onConflictDoUpdate({
      target: [contacts.accountId, contacts.email],
      set: name ? { name, updatedAt: now } : { updatedAt: now },
    })

  const roleCompany = (input.roleCompany ?? '').trim()
  const relationship = (input.relationship ?? '').trim()
  const topics = (input.topics ?? '').trim()
  const currentWork = (input.currentWork ?? '').trim()

  if (roleCompany || relationship || topics || currentWork) {
    const existing = await getContactContext(owner, email)
    await saveContactContext(
      owner,
      email,
      {
        roleCompany: roleCompany || existing?.roleCompany || '',
        relationship: relationship || existing?.relationship || '',
        topics: topics || existing?.topics || '',
        currentWork: currentWork || existing?.currentWork || '',
        importance: existing?.importance ?? null,
      },
      'user',
    )
  }

  for (const raw of input.tags ?? []) {
    const tag = normaliseContactTag(raw)
    if (!tag) continue
    await setContactTag(owner, email, tag, true)
  }

  return { email }
}

/**
 * Rename a contact on every mailbox the user has, or clear the name.
 *
 * Unlike the send path, an explicit empty name clears the stored one: this is
 * a deliberate user edit, not a nameless header passing through. When no row
 * exists for any of the user's accounts yet, one is created under the first,
 * so renaming a hand-added person who has no mail yet still works.
 */
export async function updateContactName(
  userId: string,
  email: string,
  name: string | null,
): Promise<{ error?: string }> {
  const owner = userId.trim().toLowerCase()
  if (!owner) return { error: 'You are not signed in.' }

  const parsed = parseContactEmail(email)
  if ('error' in parsed) return { error: parsed.error }
  const address = parsed.email

  const rawName = cleanName(name)
  if (rawName.length > CONTACT_NAME_MAX) {
    return {
      error: `A contact name is at most ${CONTACT_NAME_MAX} characters.`,
    }
  }
  const value = rawName.length > 0 ? rawName : null

  const accounts = await listAccounts(owner)
  if (accounts.length === 0) {
    return { error: 'Connect a mailbox before adding contacts.' }
  }
  const accountIds = accounts.map((account) => account.id)

  // The email column uses the deterministic envelope, so the plaintext address
  // matches it in SQL exactly like every other contacts query.
  const where = and(
    inArray(contacts.accountId, accountIds),
    eq(contacts.email, address),
  )
  const existing = await db
    .select({ accountId: contacts.accountId })
    .from(contacts)
    .where(where)

  const now = new Date()
  if (existing.length > 0) {
    await db.update(contacts).set({ name: value, updatedAt: now }).where(where)
  } else {
    await db.insert(contacts).values({
      accountId: accounts[0].id,
      email: address,
      name: value,
      updatedAt: now,
    })
  }

  return {}
}
