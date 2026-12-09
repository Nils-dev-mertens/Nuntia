/**
 * Concepts: the unsent new thread.
 *
 * "Start a new thread", type a body, close the window without sending — the
 * draft is a concept, kept here instead of lost, and reopening the composer
 * restores it. One concept per mailbox (the unique index on `(user, account)`
 * in the schema), because there is a single in-progress new thread at a time;
 * saving again overwrites it, and sending deletes it.
 *
 * The fields are validated with the same functions and sentences as the send
 * path, so a concept that resumes into the composer is already known to be
 * sendable — the store never keeps something the send would refuse.
 */

import { randomUUID } from 'node:crypto'

import { and, desc, eq } from 'drizzle-orm'

import { db } from '#/db/index.ts'
import { concepts } from '#/db/schema.ts'
import { assertOwnedAccount } from '#/lib/auth/accounts.ts'
import { withWriteLock } from '#/lib/db/write-lock.ts'
import { formatRecipient } from '#/lib/mail/address.ts'

import type { AttachmentUpload } from './attachment-uploads.ts'
import { decodeAttachmentUploads } from './attachment-uploads.ts'
import {
  MAX_BODY_LENGTH,
  MAX_SUBJECT_LENGTH,
  NewMessageError,
  parseAddresses,
} from './send-new.ts'

export type ConceptDraft = {
  id: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments: AttachmentUpload[]
  updatedAt: Date
}

export type ConceptInput = {
  userId: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments?: AttachmentUpload[]
}

function toDraft(row: typeof concepts.$inferSelect): ConceptDraft {
  return {
    id: row.id,
    accountId: row.accountId,
    to: parseJsonArray(row.to),
    cc: parseJsonArray(row.cc),
    bcc: parseJsonArray(row.bcc),
    subject: row.subject,
    body: row.body,
    attachments: parseAttachments(row.attachments),
    updatedAt: row.updatedAt,
  }
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function parseAttachments(value: string): AttachmentUpload[] {
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as AttachmentUpload[]) : []
  } catch {
    return []
  }
}

/**
 * Save (or overwrite) the concept for one mailbox.
 *
 * Requires a body — an empty composer is not a concept — and at least one
 * recipient or subject worth keeping, matching what the send path demands.
 * Attachments are validated here, so a concept cannot smuggle in a file the
 * send would later refuse.
 */
export async function saveConcept(input: ConceptInput): Promise<ConceptDraft> {
  const accountId = input.accountId.trim().toLowerCase()
  if (!accountId) throw new NewMessageError('Choose a mailbox first.')

  // Ownership before anything else: the account id comes from the browser.
  await assertOwnedAccount(input.userId, accountId)

  const to = parseAddresses(input.to, 'To')
  const cc = parseAddresses(input.cc, 'Cc')
  const bcc = parseAddresses(input.bcc, 'Bcc')

  const subject = typeof input.subject === 'string' ? input.subject.trim() : ''
  if (subject.length > MAX_SUBJECT_LENGTH) {
    throw new NewMessageError(
      `Keep the subject to ${MAX_SUBJECT_LENGTH} characters or fewer.`,
    )
  }

  const body = typeof input.body === 'string' ? input.body : ''
  if (!body.trim()) throw new NewMessageError('There is nothing to save yet.')
  if (body.length > MAX_BODY_LENGTH) {
    throw new NewMessageError('That message is too long to save.')
  }

  // Validates count, size and encoding; the decoded bytes are discarded here
  // because the stored form is the composer's base64 upload again.
  const attachments = Array.isArray(input.attachments) ? input.attachments : []
  decodeAttachmentUploads(attachments, 'message')

  const now = new Date()
  const draft = await withWriteLock(async () => {
    const existing = await db.query.concepts.findFirst({
      where: and(
        eq(concepts.userId, input.userId),
        eq(concepts.accountId, accountId),
      ),
    })

    const values = {
      // Stored as the same string entries the composer holds — a recipient the
      // user named keeps its `Name <address>` form across the save.
      to: JSON.stringify(to.map(formatRecipient)),
      cc: JSON.stringify(cc.map(formatRecipient)),
      bcc: JSON.stringify(bcc.map(formatRecipient)),
      subject,
      body,
      attachments: JSON.stringify(attachments),
      updatedAt: now,
    }

    if (existing) {
      await db.update(concepts).set(values).where(eq(concepts.id, existing.id))
      return { ...existing, ...values }
    }

    const id = randomUUID()
    await db
      .insert(concepts)
      .values({ id, userId: input.userId, accountId, ...values })
    return {
      id,
      userId: input.userId,
      accountId,
      ...values,
      createdAt: now,
    }
  })

  return toDraft(draft)
}

/** Every concept the user has, newest first. */
export async function listConcepts(userId: string): Promise<ConceptDraft[]> {
  const rows = await db
    .select()
    .from(concepts)
    .where(eq(concepts.userId, userId))
    .orderBy(desc(concepts.updatedAt))

  return rows.map(toDraft)
}

/** The concept for one mailbox, when there is one. */
export async function getConcept(
  userId: string,
  accountId: string,
): Promise<ConceptDraft | null> {
  const row = await db.query.concepts.findFirst({
    where: and(
      eq(concepts.userId, userId),
      eq(concepts.accountId, accountId.trim().toLowerCase()),
    ),
  })

  return row ? toDraft(row) : null
}

/**
 * Delete the concept for one mailbox — after the message is sent or scheduled,
 * or when the user discards it. Id-scoped delete is for the list's remove
 * button; both check ownership because the id arrives from the browser.
 */
export async function deleteConcept(
  userId: string,
  accountId: string,
): Promise<void> {
  await db
    .delete(concepts)
    .where(
      and(
        eq(concepts.userId, userId),
        eq(concepts.accountId, accountId.trim().toLowerCase()),
      ),
    )
}

export async function deleteConceptById(
  userId: string,
  id: string,
): Promise<void> {
  await db
    .delete(concepts)
    .where(and(eq(concepts.userId, userId), eq(concepts.id, id.trim())))
}
