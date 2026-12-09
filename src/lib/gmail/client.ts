/**
 * Gmail API client.
 *
 * An interface plus a real implementation, so sync can be tested against a fake
 * without touching the network. Everything the sync layer needs is expressed
 * here — it never imports `googleapis` types directly.
 */

import { formatRecipient } from '#/lib/mail/address.ts'
import { buildMimeMessage } from '#/lib/mail/index.ts'
import type { ParsedMessage } from '#/lib/mail/index.ts'
import type { createGmailClient } from '#/lib/auth/google.ts'
import type {
  AttachmentPayload,
  HistoryPage,
  MailboxClient,
  ProviderMessage,
  ProviderPart,
  ProviderThread,
  SendResult,
  ThreadListPage,
} from '#/lib/mailbox/types.ts'

/** The authenticated Gmail client, as returned by `createGmailClient`. */
type GmailApi = Awaited<ReturnType<typeof createGmailClient>>

/**
 * Gmail's wire shapes are the neutral provider shapes.
 *
 * The mailbox seam expects a MIME tree, which is exactly what Gmail returns, so
 * this adapter is a mapping rather than a translation. Re-exported under the old
 * names so call sites that mean "Gmail's payload" still read that way.
 */
export type GmailPart = ProviderPart
export type GmailMessage = ProviderMessage
export type GmailThread = ProviderThread
export type {
  AttachmentPayload,
  HistoryPage,
  MailboxClient,
  ProviderMessage,
  ProviderPart,
  ProviderThread,
  SendResult,
  ThreadListPage,
}

/**
 * Real implementation backed by `googleapis`.
 *
 * Uses `format: 'full'` rather than `'raw'`: attachment bodies are not inlined
 * in the structured payload, so they are fetched on demand. That keeps thread
 * responses small and matches the schema's nullable `localPath` — an attachment
 * with no cached file is simply not downloaded yet.
 */
/**
 * How the client reacts to a rate-limited request.
 *
 * Injectable so tests can drive the retry loop without real timers.
 */
export type GmailRetryPolicy = {
  /** Attempts to make _after_ the first failure. */
  maxRetries: number
  /** Milliseconds to wait before retrying attempt `attempt` (0-indexed). */
  backoffMs: (attempt: number, retryAfterMs: number | null) => number
}

/** Base for the exponential backoff; doubled per attempt, then jittered. */
const BASE_BACKOFF_MS = 1_500
/** Ceiling for a single backoff, so a bad retry cannot hang a request. */
const MAX_BACKOFF_MS = 30_000

const DEFAULT_RETRY: GmailRetryPolicy = {
  maxRetries: 4,
  backoffMs: (attempt, retryAfterMs) => {
    // Google's own guidance wins when it sends `Retry-After`.
    if (retryAfterMs !== null) return Math.min(retryAfterMs, MAX_BACKOFF_MS)

    const capped = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS)
    // Full jitter, so concurrent retries do not re-collide on the same tick.
    return Math.round(capped * (0.5 + Math.random() * 0.5))
  },
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createGmailApiClient(
  gmail: GmailApi,
  userEmail: string,
  retry: GmailRetryPolicy = DEFAULT_RETRY,
): MailboxClient {
  /**
   * Run one request, retrying while Gmail is rate-limiting us.
   *
   * Every call goes through here, so a quota spike on any endpoint — the
   * backfill listing, a thread fetch, the history cursor — backs off and retries
   * rather than failing the whole sync. Only `GmailRateLimitError` is retried;
   * auth, 404 and real 5xx errors keep their own behaviour.
   */
  const req = async <T>(fn: () => Promise<{ data: T }>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await fn()
        return data
      } catch (error) {
        const wrapped = wrapGmailError(error)

        if (
          wrapped instanceof GmailRateLimitError &&
          attempt < retry.maxRetries
        ) {
          await sleep(retry.backoffMs(attempt, wrapped.retryAfterMs))
          continue
        }

        throw wrapped
      }
    }
  }

  /**
   * Send one raw RFC 5322 message.
   *
   * Shared by the reply path (which is handed a composed message) and the new-
   * thread path (which builds one here), so Gmail's base64url requirement lives
   * in one place.
   */
  const sendRaw = async (
    raw: string,
    opts?: { threadId?: string },
  ): Promise<SendResult> => {
    // Gmail wants base64url, not standard base64: `+` and `/` must be
    // translated and the padding dropped, or the API rejects the request.
    const encoded = Buffer.from(raw, 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')

    const data = await req(() =>
      gmail.users.messages.send({
        userId: 'me',
        requestBody: { raw: encoded, threadId: opts?.threadId },
      }),
    )

    return {
      id: data.id ?? '',
      threadId: data.threadId ?? null,
      labelIds: data.labelIds ?? [],
    }
  }

  /**
   * Fetch one thread with every message payload.
   *
   * Shared by the sync path and the contact search: both need bodies, and the
   * only difference between them is how the thread id was found.
   */
  const fetchThread = async (threadId: string): Promise<ProviderThread> => {
    const data = await req(() =>
      gmail.users.threads.get({
        userId: 'me',
        id: threadId,
        format: 'full',
      }),
    )

    return {
      id: data.id ?? threadId,
      cursor: data.historyId ?? '',
      messages: (data.messages ?? []).map((m) => ({
        id: m.id ?? '',
        threadId: m.threadId ?? threadId,
        labelIds: m.labelIds ?? [],
        internalDate: m.internalDate ?? null,
        snippet: m.snippet ?? null,
        payload: m.payload ? toGmailPart(m.payload) : null,
      })),
    }
  }

  return {
    provider: 'google',
    capabilities: { structuredReply: false, delta: true },

    async getProfileHistoryId() {
      const data = await req(() => gmail.users.getProfile({ userId: 'me' }))
      return data.historyId ?? ''
    },

    async listThreads({ pageToken, maxResults = 100, query }) {
      const data = await req(() =>
        gmail.users.threads.list({
          userId: 'me',
          maxResults,
          pageToken: pageToken ?? undefined,
          q: query,
        }),
      )

      return {
        threads: (data.threads ?? []).map((t) => ({
          id: t.id ?? '',
          cursor: t.historyId ?? '',
        })),
        nextPageToken: data.nextPageToken,
        resultSizeEstimate: data.resultSizeEstimate,
      }
    },

    async getThread(threadId) {
      return fetchThread(threadId)
    },

    async searchThreads({ from, maxResults = 5 }) {
      // The address is bare, so the query is built here rather than by a caller
      // that would have to know this is Gmail's syntax. `from:` matches the
      // header's address only, which is what "mail from this person" means.
      const data = await req(() =>
        gmail.users.threads.list({
          userId: 'me',
          maxResults,
          q: `from:${from}`,
        }),
      )

      const ids = (data.threads ?? [])
        .map((thread) => thread.id)
        .filter((id): id is string => Boolean(id))

      // One fetch per thread, bounded by `maxResults`: this answers a person
      // waiting for a profile, not a page of a backfill.
      return Promise.all(ids.map(fetchThread))
    },

    async setThreadUnread(threadId, unread) {
      // `threads.modify` applies the label change to every message in the
      // thread, which is exactly what Gmail's own mark-as-read does. Removing
      // the label is read; adding it is unread.
      await req(() =>
        gmail.users.threads.modify({
          userId: 'me',
          id: threadId,
          requestBody: unread
            ? { addLabelIds: ['UNREAD'] }
            : { removeLabelIds: ['UNREAD'] },
        }),
      )
    },

    async setThreadFolder(threadId, folder) {
      // One label change for the whole thread. Gmail's own folders are system
      // labels, so "move to spam" is `add SPAM` and `remove INBOX` — there is no
      // destination folder to address. Restoring is the reverse, and clears the
      // other system labels so a thread cannot sit in two places at once.
      const requestBody =
        folder === 'inbox'
          ? { addLabelIds: ['INBOX'], removeLabelIds: ['SPAM', 'TRASH'] }
          : folder === 'archive'
            ? { removeLabelIds: ['INBOX'] }
            : folder === 'trash'
              ? {
                  addLabelIds: ['TRASH'],
                  removeLabelIds: ['INBOX', 'SPAM'],
                }
              : {
                  addLabelIds: ['SPAM'],
                  removeLabelIds: ['INBOX', 'TRASH'],
                }

      await req(() =>
        gmail.users.threads.modify({
          userId: 'me',
          id: threadId,
          requestBody,
        }),
      )
    },

    async deleteThreadPermanently(threadId) {
      // Gmail's `threads.delete` is the permanent form: the thread does not go
      // to Trash, it is gone. The caller only reaches this from a thread that
      // Gmail already reports as trashed.
      await req(() =>
        gmail.users.threads.delete({ userId: 'me', id: threadId }),
      )
    },

    async listHistory({ startHistoryId, pageToken }) {
      const data = await req(() =>
        gmail.users.history.list({
          userId: 'me',
          startHistoryId,
          pageToken: pageToken ?? undefined,
          historyTypes: ['messageAdded', 'labelAdded', 'labelRemoved'],
        }),
      )

      return {
        history: (data.history ?? []).map((h) => ({
          id: h.id ?? '',
          // Schema$History.messages entries carry id and threadId directly.
          messages: (h.messages ?? [])
            .map((m) => ({ id: m.id ?? '', threadId: m.threadId ?? '' }))
            .filter((m) => m.threadId !== ''),
        })),
        nextPageToken: data.nextPageToken,
        cursor: data.historyId,
      }
    },

    async getAttachment(messageId, attachmentId) {
      // Note the param is `id`, not `attachmentId`, in the Gmail typings.
      const data = await req(() =>
        gmail.users.messages.attachments.get({
          userId: 'me',
          messageId,
          id: attachmentId,
        }),
      )

      return { data: data.data ?? '', size: data.size ?? 0 }
    },

    async getEmailAddress() {
      return userEmail
    },

    async sendMessage(raw, opts) {
      return sendRaw(raw, opts)
    },

    async startWatch({ topicName }) {
      // `watch` is idempotent: calling it again on a live registration extends
      // the expiry rather than creating a second one.
      const data = await req(() =>
        gmail.users.watch({
          userId: 'me',
          requestBody: { topicName, labelIds: ['INBOX'] },
        }),
      )

      // `expiration` is epoch milliseconds as a string, and absent when Google
      // is already watching: keep a conservative window rather than claiming an
      // expiry we were not given.
      const expiresAtMs = Number(data.expiration)
      return {
        expiresAt: Number.isFinite(expiresAtMs)
          ? new Date(expiresAtMs)
          : new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
      }
    },

    async sendNewMessage(payload) {
      const { raw } = buildMimeMessage({
        // Names the user gave a recipient go into the header as
        // `Name <address>`; a bare address stays bare.
        to: payload.to.map(formatRecipient),
        cc: payload.cc.map(formatRecipient),
        bcc: payload.bcc.map(formatRecipient),
        subject: payload.subject,
        body: payload.text,
        html: payload.html,
        attachments: payload.attachments,
      })

      // No `threadId`: Gmail creates the thread from the message itself.
      return sendRaw(raw)
    },
  }
}

/** Recursively convert Gmail's payload tree into our own shape. */
function toGmailPart(part: {
  partId?: string | null
  mimeType?: string | null
  filename?: string | null
  body?: {
    data?: string | null
    attachmentId?: string | null
    size?: number | null
  } | null
  headers?: Array<{ name?: string | null; value?: string | null }> | null
  parts?: unknown[] | null
}): ProviderPart {
  const headers: Record<string, string> = {}
  for (const h of part.headers ?? []) {
    if (h.name) headers[h.name.toLowerCase()] = h.value ?? ''
  }

  const node: ProviderPart = {
    partId: part.partId ?? '',
    mimeType: part.mimeType ?? 'application/octet-stream',
    filename: part.filename ?? null,
    headers,
    children: [],
  }

  // `body.data` is only present for non-ASCII text parts; attachments instead
  // carry an attachmentId and are fetched separately.
  if (part.body?.data) node.data = part.body.data
  if (part.body?.attachmentId)
    node.headers['x-attachment-id'] = part.body.attachmentId

  // The size lives on `body.size` and nowhere in the headers, but
  // `collectAttachments` reads a part's metadata from the header tree. Without
  // this the size was silently dropped and every stored attachment claimed to
  // be 0 bytes, so every chip in the chat view read "0 B".
  if (typeof part.body?.size === 'number' && part.body.size > 0) {
    node.headers['x-attachment-size'] = String(part.body.size)
  }

  for (const child of (part.parts ?? []) as Array<typeof part>) {
    node.children.push(toGmailPart(child))
  }

  return node
}

/**
 * Turn a Gmail error into something a human can act on.
 *
 * The sync layer surfaces these, and "invalid_grant" in particular means the
 * user revoked access — it needs different handling from a transient 503.
 */
export function wrapGmailError(error: unknown): Error {
  // `error` is `unknown`, so this assertion is the only way to reach the shape
  // Google actually throws. It stays nullish-able on purpose: every level below
  // is optional in practice, and `.at(0)` avoids claiming the array is non-empty.
  const anyErr = error as
    | {
        code?: number
        message?: string
        errors?: Array<{ reason?: string }>
        response?: {
          status?: number
          headers?: Record<string, unknown>
          data?: { error?: { errors?: Array<{ reason?: string }> } }
        }
      }
    | null
    | undefined

  const status =
    anyErr?.response?.status ??
    (typeof anyErr?.code === 'number' ? anyErr.code : undefined)

  const reason =
    anyErr?.response?.data?.error?.errors?.at(0)?.reason ??
    anyErr?.errors?.at(0)?.reason

  if (reason === 'invalid_grant' || status === 401) {
    return new GmailAuthError(
      'Gmail rejected the stored credentials. The user may have revoked access — they need to sign in again.',
    )
  }

  // Gmail reports an exhausted per-user rate limit or daily quota as **403**, not
  // 429, with a reason of `rateLimitExceeded`/`quotaExceeded` — or, on the newer
  // quota model, only a message naming the metric. Treating only 429 as a rate
  // limit meant the real Gmail response surfaced as a hard "Sync failed" instead
  // of being retried.
  const message = anyErr?.message ?? ''
  const isQuota =
    reason === 'rateLimitExceeded' ||
    reason === 'quotaExceeded' ||
    /quota exceeded|rate limit exceeded|user rate limit|too many requests/i.test(
      message,
    )

  if (status === 429 || (status === 403 && isQuota)) {
    return new GmailRateLimitError(
      'Gmail is rate-limiting requests (quota exceeded). Nuntia will retry on the next sync.',
      retryAfterMsOf(anyErr?.response?.headers),
    )
  }

  // A grant made for fewer scopes than this install now asks for. Gmail answers
  // `threads.modify` with 403 and "insufficient authentication scopes"; the
  // mailbox keeps syncing, so this is the only sign that marking mail read can
  // never work until the user signs in again.
  if (
    status === 403 &&
    (reason === 'insufficientPermissions' ||
      /insufficient (authentication )?scopes?|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(
        message,
      ))
  ) {
    return new GmailAuthError(
      'Gmail did not grant the permission needed to mark mail as read. The user needs to sign in again.',
    )
  }

  if (status === 404) {
    return new GmailNotFoundError(
      'The requested Gmail resource no longer exists.',
    )
  }

  return new Error(
    `Gmail request failed${status ? ` (${status})` : ''}: ${
      anyErr?.message ?? 'unknown error'
    }`,
  )
}

/** Credentials rejected or revoked — the user must re-authenticate. */
export class GmailAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GmailAuthError'
  }
}

/**
 * Parse a `Retry-After` header, which may be a number of seconds or an HTTP
 * date. Returns null when absent or unrecognisable.
 */
function retryAfterMsOf(
  headers: Record<string, unknown> | undefined,
): number | null {
  // Header names are case-insensitive; gaxios lowercases them, but be defensive.
  const raw = headers?.['retry-after'] ?? headers?.['Retry-After']

  if (typeof raw === 'number') return Math.max(0, raw * 1000)
  if (typeof raw !== 'string') return null

  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)

  const date = Date.parse(raw)
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now())
}

/** Rate limited — callers should back off, not retry immediately. */
export class GmailRateLimitError extends Error {
  /** Google's `Retry-After`, if it sent one, in milliseconds. */
  readonly retryAfterMs: number | null

  constructor(message: string, retryAfterMs: number | null = null) {
    super(message)
    this.name = 'GmailRateLimitError'
    this.retryAfterMs = retryAfterMs
  }
}

/** A thread or message was deleted between listing and fetching. */
export class GmailNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GmailNotFoundError'
  }
}

/** Re-exported so callers can build a ParsedMessage from a Gmail message. */
export type { ParsedMessage }
