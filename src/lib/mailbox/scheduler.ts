/**
 * Scheduled sends: a message that must leave at a later time.
 *
 * The composer's "Send later" stores the message here as `pending` instead of
 * handing it to the provider. There is no daemon in this app, so due rows are
 * dispatched from the places the user already visits — the mailbox loader and
 * the compose state load both run `dispatchDueScheduledSends`, which sends
 * every pending row whose time has come through the ordinary `sendNewMessage`
 * path: same ownership check, validation, greeting and signature restoration,
 * attachment limits and contact recording as an immediate send.
 *
 * A row ends `sent` (with the provider's thread id) or `failed` (with the
 * provider's sentence, shown in the scheduled list); the user can `cancelled`
 * a pending row from the composer.
 */

import { randomUUID } from 'node:crypto'

import { and, asc, desc, eq, lte, sql } from 'drizzle-orm'

import { db } from '#/db/index.ts'
import { scheduledSends } from '#/db/schema.ts'
import type { ScheduledSendStatus } from '#/db/schema.ts'
import { assertOwnedAccount } from '#/lib/auth/accounts.ts'
import { withWriteLock } from '#/lib/db/write-lock.ts'
import { formatRecipient } from '#/lib/mail/address.ts'

import type { AttachmentUpload } from './attachment-uploads.ts'
import { decodeAttachmentUploads } from './attachment-uploads.ts'
import { createMailboxClientFor } from './provider.ts'
import {
  MAX_BODY_LENGTH,
  MAX_SUBJECT_LENGTH,
  NewMessageError,
  parseAddresses,
  sendNewMessage,
} from './send-new.ts'

/** A scheduled time must be at least this far ahead — "now" is a plain send. */
export const MIN_SCHEDULE_LEAD_MS = 60_000
/** …and no more than a year out; beyond that the draft is the right tool. */
export const MAX_SCHEDULE_HORIZON_MS = 365 * 24 * 60 * 60 * 1000

export type ScheduledSendInfo = {
  id: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments: AttachmentUpload[]
  sendAt: Date
  status: ScheduledSendStatus
  threadId: string | null
  error: string | null
  sentAt: Date | null
}

export type ScheduleInput = {
  userId: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments?: AttachmentUpload[]
  /** Epoch milliseconds when the message must leave. */
  sendAt: number
}

function toInfo(row: typeof scheduledSends.$inferSelect): ScheduledSendInfo {
  return {
    id: row.id,
    accountId: row.accountId,
    to: parseJsonArray(row.to),
    cc: parseJsonArray(row.cc),
    bcc: parseJsonArray(row.bcc),
    subject: row.subject,
    body: row.body,
    attachments: parseAttachments(row.attachments),
    sendAt: row.sendAt,
    status: row.status,
    threadId: row.threadId,
    error: row.error,
    sentAt: row.sentAt,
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
 * Store a message to be sent at `sendAt`.
 *
 * Validated exactly like a send — recipients, subject, body, attachments — so
 * the dispatch later cannot fail on anything the composer already accepted.
 * The time must be in the future (with a small lead) and within a year.
 */
export async function scheduleMessage(
  input: ScheduleInput,
): Promise<ScheduledSendInfo> {
  const accountId = input.accountId.trim().toLowerCase()
  if (!accountId) throw new NewMessageError('Choose a mailbox to send from.')

  // Ownership before anything else: the account id comes from the browser.
  await assertOwnedAccount(input.userId, accountId)

  const to = parseAddresses(input.to, 'To')
  const cc = parseAddresses(input.cc, 'Cc')
  const bcc = parseAddresses(input.bcc, 'Bcc')

  if (to.length === 0 && cc.length === 0 && bcc.length === 0) {
    throw new NewMessageError('Add at least one recipient.')
  }

  const subject = typeof input.subject === 'string' ? input.subject.trim() : ''
  if (!subject) throw new NewMessageError('Give the message a subject.')
  if (subject.length > MAX_SUBJECT_LENGTH) {
    throw new NewMessageError(
      `Keep the subject to ${MAX_SUBJECT_LENGTH} characters or fewer.`,
    )
  }

  const body = typeof input.body === 'string' ? input.body : ''
  if (body.length > MAX_BODY_LENGTH) {
    throw new NewMessageError('That message is too long to send.')
  }

  const attachments = Array.isArray(input.attachments) ? input.attachments : []
  decodeAttachmentUploads(attachments, 'message')
  if (!body.trim() && attachments.length === 0) {
    throw new NewMessageError('Cannot schedule an empty message.')
  }

  const sendAt = Number(input.sendAt)
  const now = Date.now()
  if (!Number.isFinite(sendAt)) {
    throw new NewMessageError('Pick a time to send the message.')
  }
  if (sendAt <= now + MIN_SCHEDULE_LEAD_MS) {
    throw new NewMessageError('Pick a time at least a minute in the future.')
  }
  if (sendAt > now + MAX_SCHEDULE_HORIZON_MS) {
    throw new NewMessageError('Schedule no more than a year ahead.')
  }

  const id = randomUUID()
  const row = await withWriteLock(async () => {
    await db.insert(scheduledSends).values({
      id,
      userId: input.userId,
      accountId,
      // Stored as the same string entries the composer holds, name included;
      // the dispatch parses them again through the shared parser on the way out.
      to: JSON.stringify(to.map(formatRecipient)),
      cc: JSON.stringify(cc.map(formatRecipient)),
      bcc: JSON.stringify(bcc.map(formatRecipient)),
      subject,
      body,
      attachments: JSON.stringify(attachments),
      sendAt: new Date(sendAt),
    })
    return db.query.scheduledSends.findFirst({
      where: eq(scheduledSends.id, id),
    })
  })

  if (!row) throw new NewMessageError('The message could not be scheduled.')
  return toInfo(row)
}

/**
 * Every scheduled send of the user's, pending first (soonest first), then the
 * finished ones newest first — the list the composer shows.
 */
export async function listScheduledSends(
  userId: string,
): Promise<ScheduledSendInfo[]> {
  const rows = await db
    .select()
    .from(scheduledSends)
    .where(eq(scheduledSends.userId, userId))
    .orderBy(
      // Pending first, soonest first; the finished rows follow, newest first.
      sql`CASE WHEN ${scheduledSends.status} = 'pending' THEN 0 ELSE 1 END`,
      asc(scheduledSends.sendAt),
      desc(scheduledSends.updatedAt),
    )

  return rows.map(toInfo)
}

/**
 * Cancel a pending scheduled send. Returns false when the row is missing,
 * foreign, or already finished — only a pending row can be cancelled.
 */
export async function cancelScheduledSend(
  userId: string,
  id: string,
): Promise<boolean> {
  const result = await withWriteLock(async () => {
    const row = await db.query.scheduledSends.findFirst({
      where: and(
        eq(scheduledSends.userId, userId),
        eq(scheduledSends.id, id.trim()),
      ),
    })
    if (!row || row.status !== 'pending') return false

    await db
      .update(scheduledSends)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(scheduledSends.id, row.id))
    return true
  })

  return result
}

export type DispatchResult = {
  sent: number
  failed: number
}

/**
 * Send every pending scheduled send whose time has come.
 *
 * One row's failure must not block the others, and a failure must never be
 * retried in a hot loop: the row is marked `failed` with the provider's
 * sentence, and only `pending` rows are ever picked up. The mailbox client is
 * injectable so tests can drive dispatch without a credential.
 */
export async function dispatchDueScheduledSends(
  userId: string,
  deps: { clientFor?: typeof createMailboxClientFor; now?: Date } = {},
): Promise<DispatchResult> {
  const clientFor = deps.clientFor ?? createMailboxClientFor
  const now = deps.now ?? new Date()

  const due = await db
    .select()
    .from(scheduledSends)
    .where(
      and(
        eq(scheduledSends.userId, userId),
        eq(scheduledSends.status, 'pending'),
        lte(scheduledSends.sendAt, now),
      ),
    )
    .orderBy(asc(scheduledSends.sendAt))

  const result: DispatchResult = { sent: 0, failed: 0 }

  for (const row of due) {
    const attachments = parseAttachments(row.attachments)
    try {
      const sent = await sendNewMessage(
        {
          userId,
          accountId: row.accountId,
          to: parseJsonArray(row.to),
          cc: parseJsonArray(row.cc),
          bcc: parseJsonArray(row.bcc),
          subject: row.subject,
          body: row.body,
          attachments,
        },
        { clientFor },
      )
      await db
        .update(scheduledSends)
        .set({
          status: 'sent',
          threadId: sent.threadId,
          sentAt: new Date(),
          error: null,
          updatedAt: new Date(),
        })
        .where(eq(scheduledSends.id, row.id))
      result.sent += 1
    } catch (error) {
      await db
        .update(scheduledSends)
        .set({
          status: 'failed',
          error:
            error instanceof Error
              ? error.message
              : 'Could not send the message.',
          updatedAt: new Date(),
        })
        .where(eq(scheduledSends.id, row.id))
      result.failed += 1
    }
  }

  return result
}
