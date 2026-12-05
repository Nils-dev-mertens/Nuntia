/**
 * Persistence for conversations.
 *
 * The pure model in `model.ts` has no idea this exists. Everything here maps
 * between the domain shape and the Drizzle schema, and is the only place that
 * knows both.
 */

import { randomUUID } from 'node:crypto'

import { and, between, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'

import { db } from '#/db/index.ts'
import { withWriteLock } from '#/lib/db/write-lock.ts'
import { sanitizeSignatureForSave } from '#/lib/mail/signature.ts'
import { replyStylesForUser } from '#/lib/reply-styles.ts'
import {
  attachments,
  contacts,
  contextRevisions,
  conversations,
  decisions,
  messages as messagesTable,
  accounts,
  senderProfiles,
  senderSignals,
} from '#/db/schema.ts'
import type {
  Conversation,
  ConversationAttachment,
  ConversationMessage,
  DoneMark,
  ImportanceOverride,
  ParsingPreferences,
  StateOverride,
} from './model.ts'
import type { MailFolder } from '#/lib/mail-folders.ts'

import {
  REPLY_LINK_WINDOW_MS,
  replyReferenceIds,
  sameThreadIdentity,
  sameThreadReply,
  THREAD_IDENTITY_WINDOW_MS,
  threadIdentity,
} from './merge.ts'
import type { AccountConversation, ThreadIdentity } from './merge.ts'
import type { Decision } from './decision.ts'
import { cleanMessage, conversationId, otherPartyOf } from './model.ts'
import { isAutomatedThread } from './automated.ts'

/**
 * Revision of the derived conversation fields.
 *
 * Bump this whenever a new derived column is added to `conversations`. Sync only
 * rewrites threads Gmail reports as changed, so without this a new column would
 * sit at its migration default for every conversation that had already been
 * synced — and nothing would report a problem. `backfillDerivedFields` closes
 * that gap from the messages already stored locally, with no API calls.
 *
 * v2 — `messages.body_html` is now populated for every message that has an HTML
 * part, not only HTML-only mail. This cannot be backfilled locally: the old rows
 * stored no HTML at all, so recovering it needs a re-fetch from Gmail.
 *
 * v3 — greeting/signature detection was rewritten. Unlike v2 this *can* be
 * applied locally, because retained message source is available to
 * `reparseStoredMessages`; legacy rows use the best reconstruction possible.
 * Only text that was wrongly removed before source retention needs `rebackfill`.
 *
 * v4 — `conversations.replyable` was added. Derived from the stored sender
 * addresses alone, so it backfills locally like v1; the decision model's
 * contribution is only recomputed on the next sync or manual re-analyse.
 *
 * v5 — the classifier changed. Bulk and machine mail now rank `low-priority`
 * instead of claiming action, and the model may drop a rule's `needs-action`. A
 * stored `state` is only recomputed when a thread is re-decided, so unlike v4
 * this cannot be a column backfill: the version pass re-runs the pipeline over
 * the stored conversations (`redecideStoredConversations`).
 *
 * v6 — the original text and HTML bodies are stored alongside the cleaned view,
 * allowing parser preference changes to recover content losslessly.
 *
 * v7 — quote detection now needs stronger evidence and uses explicit HTML quote
 * containers when present, preventing real inline text from being removed as an
 * accidental blockquote.
 */
export const DERIVED_VERSION = 7

/**
 * Recompute derived fields for every conversation of an account.
 *
 * Reads from the local database only — no Gmail round trip — because everything
 * needed is already persisted in `messages`. Idempotent, so it is safe to run
 * again after a crash, and cheap enough to run on load when the version lags.
 */
export async function backfillDerivedFields(
  ownerEmail: string,
  unreplyableSenders: ReadonlySet<string> = new Set(),
): Promise<number> {
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.accountId, ownerEmail))

  await withWriteLock(async () => {
    for (const { id } of rows) {
      const msgs = await db
        .select({
          from: messagesTable.from,
          isFromOwner: messagesTable.isFromAccountOwner,
          sentAt: messagesTable.sentAt,
        })
        .from(messagesTable)
        .where(eq(messagesTable.conversationId, id))

      const isAutomated = isAutomatedThread(msgs, ownerEmail)
      // The user's own mark is read here for the same reason the decision layer
      // reads it: this pass recomputes a *derived* column, and replyability is
      // no longer purely derived. Without it a version bump would silently put
      // the composer back on every thread from a marked sender.
      const marked = unreplyableSenders.has(otherPartyOf({ messages: msgs }))
      await db
        .update(conversations)
        .set({ isAutomated, replyable: !isAutomated && !marked })
        .where(eq(conversations.id, id))
    }
  })

  return rows.length
}

/** Rebuild a best-effort original body from the pieces retained by old parsers. */
function reconstructStoredSource(parts: {
  body: string | null
  greeting: string | null
  signature: string | null
  quote: string | null
}): string | null {
  const body = parts.body?.trim() ?? ''
  const greeting = parts.greeting?.trim() ?? ''
  const signature = parts.signature?.trim() ?? ''
  const quote = parts.quote?.trim() ?? ''
  if (!body && quote)
    return [greeting, quote, signature].filter(Boolean).join('\n\n')

  // A retained quote is already inline in the body when quoted-history stripping
  // was disabled. Append it only when the cleaned body ended before it.
  const bodyWithQuote =
    quote && !body.includes(quote)
      ? [body, quote].filter(Boolean).join('\n\n')
      : body
  const reconstructed = [greeting, bodyWithQuote, signature]
    .filter(Boolean)
    .join('\n\n')
    .trim()
  return reconstructed || null
}

/**
 * Re-apply the parser to messages already in the database.
 *
 * Original text and HTML bodies are retained locally, so changed parsing
 * preferences can re-run against the same source rather than guessing from a
 * previously cleaned body. Legacy rows without originals use a reconstruction
 * fallback from their stored components. Idempotent for a fixed preference set.
 */
export async function reparseStoredMessages(
  ownerEmail: string,
  context: ParsingProfileContext,
  senderEmail?: string,
): Promise<number> {
  const conversationRows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.accountId, ownerEmail))

  const conversationIds = conversationRows.map((row) => row.id)
  if (conversationIds.length === 0) return 0

  const rows = await db
    .select({
      id: messagesTable.id,
      from: messagesTable.from,
      rawBodyText: messagesTable.rawBodyText,
      rawBodyHtml: messagesTable.rawBodyHtml,
      bodyText: messagesTable.bodyText,
      bodyHtml: messagesTable.bodyHtml,
      greetingText: messagesTable.greetingText,
      signatureText: messagesTable.signatureText,
      strippedQuote: messagesTable.strippedQuote,
    })
    .from(messagesTable)
    .where(inArray(messagesTable.conversationId, conversationIds))

  let updated = 0

  await withWriteLock(async () => {
    for (const row of rows) {
      const messageSender = row.from.email.trim().toLowerCase()
      if (senderEmail && messageSender !== senderEmail.trim().toLowerCase()) {
        continue
      }
      // A sender without a profile has no entry here at runtime, so default the
      // lookup rather than relying on the index signature.
      const senderPreferences = context.parsingPreferences[messageSender] ?? {}
      const preferences: ParsingPreferences = {
        stripQuotedHistory:
          senderPreferences.stripQuotedHistory ??
          context.parsingDefaults.stripQuotedHistory,
        stripGreeting:
          senderPreferences.stripGreeting ??
          context.parsingDefaults.stripGreeting,
        stripSignature:
          senderPreferences.stripSignature ??
          context.parsingDefaults.stripSignature,
      }

      // Old rows may not have their original body because the local retention
      // columns were added after the messages were first synced. Reconstruct in
      // original message order: main text contains the inline retained quote
      // when quote stripping was disabled, so do not append it a second time.
      const reconstructed = row.rawBodyText
        ? null
        : reconstructStoredSource({
            body: row.bodyText,
            greeting: row.greetingText,
            signature: row.signatureText,
            quote: row.strippedQuote,
          })
      const sourceText = row.rawBodyText ?? reconstructed
      const sourceHtml = row.rawBodyHtml ?? row.bodyHtml

      // An HTML-only message must be parsed from the HTML source. Supplying the
      // sanitized/stripped HTML as though it were the raw part prevents recovery
      // of removed quote and greeting markup.
      const reparseHtml = row.rawBodyHtml !== null ? sourceHtml : null
      const reparseText = row.rawBodyText ? sourceText : reconstructed
      if (!reparseText && !reparseHtml) continue

      const cleaned = cleanMessage(
        {
          subject: '',
          from: messageSender,
          to: [],
          cc: [],
          parts: [
            ...(reparseText
              ? [{ contentType: 'text/plain', text: reparseText }]
              : []),
            ...(reparseHtml
              ? [{ contentType: 'text/html', text: reparseHtml }]
              : []),
          ],
        },
        ownerEmail,
        preferences,
      )

      const reconstructedFromLegacy = !row.rawBodyText && !row.rawBodyHtml

      const bodyHtml = cleaned.bodyHtml ?? row.bodyHtml

      await db
        .update(messagesTable)
        .set({
          bodyText: cleaned.body,
          bodyHtml,
          greetingText: cleaned.greeting,
          signatureText: cleaned.signature,
          detectedGreetingText: cleaned.detectedGreeting,
          detectedSignatureText: cleaned.detectedSignature,
          strippedQuote: cleaned.strippedQuote,
          ...(reconstructedFromLegacy
            ? {
                rawBodyText: sourceText,
                // Never label an already-cleaned HTML body as the raw source.
                rawBodyHtml: null,
              }
            : {}),
        })
        .where(eq(messagesTable.id, row.id))

      updated++
    }
  })

  return updated
}

/** Insert or replace a conversation and everything under it. */
export async function saveConversation(
  ownerEmail: string,
  conversation: Conversation,
): Promise<void> {
  const id = conversation.id
  const now = new Date()

  // SQLite allows one writer at a time; concurrent transactions would fail with
  // SQLITE_BUSY. See src/lib/db/write-lock.ts.
  await withWriteLock(async () => {
    await db.transaction(async (tx) => {
      await tx
        .insert(conversations)
        .values({
          id,
          accountId: ownerEmail,
          providerThreadId: conversation.providerThreadId,
          subject: conversation.subject,
          participants: conversation.participants,
          folder: conversation.folder,
          state: conversation.state,
          isAutomated: conversation.isAutomated,
          replyable: conversation.replyable,
          awaitingReply: conversation.awaitingReply,
          topic: conversation.topic,
          goal: conversation.goal,
          importance: conversation.importance,
          urgency: conversation.urgency,
          requiresReply: conversation.requiresReply,
          intent: conversation.intent,
          messageCount: conversation.messageCount,
          attachmentCount: conversation.attachmentCount,
          lastMessageAt: conversation.lastMessageAt,
          // The user's own call, written from the conversation rather than
          // recomputed: `decideAndSave` puts the stored call back on the object
          // before saving, and `applyDecision` clears one the thread has
          // outrun, so this column always ends up holding what the user
          // currently means.
          stateOverride: conversation.stateOverride?.state ?? null,
          stateOverrideMessageAt: conversation.stateOverride?.messageAt ?? null,
          organizationGroupId: conversation.organizationGroupId,
          importanceOverride:
            conversation.importanceOverride?.importance ?? null,
          importanceOverrideMessageAt:
            conversation.importanceOverride?.messageAt ?? null,
          // Written from the conversation for the same reason, and "read" is as
          // user-owned as "done": `decideAndSave` and `refreshThread` put the
          // stored pair back on the object before saving, so a rebuild from Gmail
          // cannot un-read or un-finish a thread.
          seenAt: conversation.seenAt,
          unread: conversation.unread ?? null,
          doneAt: conversation.done?.doneAt ?? null,
          doneMessageAt: conversation.done?.messageAt ?? null,
          decidedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: conversations.id,
          set: {
            subject: conversation.subject,
            participants: conversation.participants,
            folder: conversation.folder,
            state: conversation.state,
            stateOverride: conversation.stateOverride?.state ?? null,
            stateOverrideMessageAt:
              conversation.stateOverride?.messageAt ?? null,
            organizationGroupId: conversation.organizationGroupId,
            importanceOverride:
              conversation.importanceOverride?.importance ?? null,
            importanceOverrideMessageAt:
              conversation.importanceOverride?.messageAt ?? null,
            seenAt: conversation.seenAt,
            unread: conversation.unread ?? null,
            doneAt: conversation.done?.doneAt ?? null,
            doneMessageAt: conversation.done?.messageAt ?? null,
            isAutomated: conversation.isAutomated,
            replyable: conversation.replyable,
            awaitingReply: conversation.awaitingReply,
            importance: conversation.importance,
            urgency: conversation.urgency,
            requiresReply: conversation.requiresReply,
            intent: conversation.intent,
            messageCount: conversation.messageCount,
            attachmentCount: conversation.attachmentCount,
            lastMessageAt: conversation.lastMessageAt,
            decidedAt: now,
            updatedAt: now,
          },
        })

      // Messages are append-only from Gmail's perspective: a thread only gains
      // new messages. Replace wholesale rather than diffing — threads are small.
      await tx.delete(messagesTable).where(eq(messagesTable.conversationId, id))

      if (conversation.messages.length > 0) {
        await tx.insert(messagesTable).values(
          conversation.messages.map((m) => ({
            id: `${id}:${m.providerMessageId}`,
            conversationId: id,
            providerMessageId: m.providerMessageId,
            internetMessageId: m.internetMessageId,
            inReplyTo: m.inReplyTo ?? null,
            referenceIds: m.references ?? [],
            from: m.from,
            to: m.to,
            cc: m.cc,
            subject: m.subject,
            snippet: m.snippet,
            rawBodyText: m.rawBodyText ?? null,
            rawBodyHtml: m.rawBodyHtml ?? null,
            bodyText: m.body,
            bodyHtml: m.bodyHtml,
            signatureText: m.signature,
            greetingText: m.greeting,
            detectedGreetingText: m.detectedGreeting,
            detectedSignatureText: m.detectedSignature,
            strippedQuote: m.strippedQuote,
            sentAt: m.sentAt,
            isFromAccountOwner: m.isFromOwner,
          })),
        )
      }

      // Everyone this thread was addressed to or from, which is the address book
      // the new-message composer offers. An address with no display name is still
      // worth keeping — a recipient picker that only knew named senders would
      // hide half the people the user has actually corresponded with. A later
      // message that omits the name must not erase the one already learned, so
      // the conflict update coalesces instead of overwriting with null.
      const addressed = conversation.participants.filter((p) => p.email.trim())
      if (addressed.length > 0) {
        await tx
          .insert(contacts)
          .values(
            addressed.map((p) => ({
              accountId: ownerEmail,
              email: p.email.trim().toLowerCase(),
              name: p.name?.trim() || null,
              updatedAt: now,
            })),
          )
          .onConflictDoUpdate({
            target: [contacts.accountId, contacts.email],
            set: {
              name: sql`coalesce(nullif(excluded.name, ''), ${contacts.name})`,
              updatedAt: sql`excluded.updated_at`,
            },
          })
      }

      if (conversation.attachments.length > 0) {
        await tx.delete(attachments).where(eq(attachments.conversationId, id))

        await tx.insert(attachments).values(
          conversation.attachments.map((a) => ({
            id: `${id}:${a.providerAttachmentId}`,
            conversationId: id,
            // Resolved to the message row id written above.
            messageId: `${id}:${a.messageId ?? a.providerMessageId}`,
            providerAttachmentId: a.providerAttachmentId,
            filename: a.filename,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
            isInline: a.isInline,
            contentId: a.contentId,
          })),
        )
      }
    })
  })
}

/**
 * The greeting and signature on the user's own most recent message in a mailbox.
 *
 * The fallback for a *new* thread, where there is no conversation to read them
 * from: how the user signed their last sent mail is the best available guess at
 * how they sign this one. `detected_*` is the pair the parser always fills in,
 * whether or not the text was stripped from the stored body.
 */
export async function getLastOwnMessageStyle(accountId: string): Promise<{
  greeting: string | null
  signature: string | null
  detectedGreeting: string | null
  detectedSignature: string | null
} | null> {
  const rows = await db
    .select({
      greeting: messagesTable.greetingText,
      signature: messagesTable.signatureText,
      detectedGreeting: messagesTable.detectedGreetingText,
      detectedSignature: messagesTable.detectedSignatureText,
    })
    .from(messagesTable)
    .innerJoin(
      conversations,
      eq(conversations.id, messagesTable.conversationId),
    )
    .where(
      and(
        eq(conversations.accountId, accountId),
        eq(messagesTable.isFromAccountOwner, true),
      ),
    )
    .orderBy(desc(messagesTable.sentAt))
    .limit(1)

  const row = rows.at(0)
  if (!row) return null
  return {
    greeting: row.greeting,
    signature: row.signature,
    detectedGreeting: row.detectedGreeting,
    detectedSignature: row.detectedSignature,
  }
}

export type SenderProfileSettings = ParsingPreferences & {
  useAccountParsingDefaults: boolean
  replyStyleEnabled: boolean
  /** A named style assigned to this sender; wins over the custom pair. */
  replyStyleId?: string | null
  replyGreeting: string | null
  replySignature: string | null
}

export type ParsingProfileContext = {
  parsingDefaults: ParsingPreferences
  parsingPreferences: Record<string, Partial<ParsingPreferences>>
  parsingProfiles: Record<string, SenderProfileSettings>
  replyStyles: {
    account: { greeting: string | null; signature: string | null }
    senders: Record<
      string,
      {
        enabled: boolean
        greeting: string | null
        signature: string | null
        /** The assigned named style, or null for the custom/account pair. */
        replyStyleId?: string | null
      }
    >
  }
}

/** Load normalized parsing and reply-style profiles for an account. */
export async function getParsingProfileContext(
  accountId: string,
): Promise<ParsingProfileContext> {
  const [account, profiles] = await Promise.all([
    db.query.accounts.findFirst({ where: eq(accounts.id, accountId) }),
    db
      .select()
      .from(senderProfiles)
      .where(eq(senderProfiles.accountId, accountId)),
  ])
  // Styles belong to the person, so every mailbox resolves against the same
  // list. A legacy account with no owner simply has none to resolve.
  const styles = account?.userId
    ? await replyStylesForUser(account.userId)
    : new Map()

  const parsingDefaults: ParsingPreferences = {
    stripQuotedHistory: account?.defaultStripQuotedHistory ?? true,
    stripGreeting: account?.defaultStripGreeting ?? true,
    stripSignature: account?.defaultStripSignature ?? true,
  }
  const parsingPreferences: ParsingProfileContext['parsingPreferences'] = {}
  const parsingProfiles: ParsingProfileContext['parsingProfiles'] = {}
  const senders: ParsingProfileContext['replyStyles']['senders'] = {}
  for (const profile of profiles) {
    const email = profile.senderEmail.trim().toLowerCase()
    const assignedStyle = profile.replyStyleId
      ? styles.get(profile.replyStyleId)
      : null
    const senderSettings: SenderProfileSettings = {
      useAccountParsingDefaults: profile.useAccountParsingDefaults,
      stripQuotedHistory: profile.stripQuotedHistory,
      stripGreeting: profile.stripGreeting,
      stripSignature: profile.stripSignature,
      replyStyleEnabled: profile.replyStyleEnabled,
      replyStyleId: profile.replyStyleId,
      replyGreeting: profile.replyGreeting,
      replySignature: profile.replySignature,
    }
    parsingProfiles[email] = senderSettings
    parsingPreferences[email] = profile.useAccountParsingDefaults
      ? parsingDefaults
      : {
          stripQuotedHistory: profile.stripQuotedHistory,
          stripGreeting: profile.stripGreeting,
          stripSignature: profile.stripSignature,
        }
    // An assigned style is the more specific instruction, so it wins over a
    // custom pair. A dangling id (style deleted out of band) falls through to
    // the custom pair rather than silently changing the greeting.
    senders[email] = assignedStyle
      ? {
          enabled: true,
          greeting: assignedStyle.greeting,
          signature: assignedStyle.signature,
          replyStyleId: assignedStyle.id,
        }
      : {
          enabled: profile.replyStyleEnabled,
          greeting: profile.replyGreeting,
          signature: profile.replySignature,
          replyStyleId: null,
        }
  }

  // The style marked default stands in for the old mailbox pair wherever a
  // sender has no explicit choice, so every existing send/preview path treats
  // it as the account fallback. It replaces that pair outright: an empty half
  // falls through to the thread's last-used wording, not to a hidden mailbox
  // value. The mailbox pair remains only for users who have not marked a style
  // default yet.
  const defaultStyle = [...styles.values()].find((style) => style.isDefault)

  return {
    parsingDefaults,
    parsingPreferences,
    parsingProfiles,
    replyStyles: {
      account: defaultStyle
        ? {
            greeting: defaultStyle.greeting,
            signature: defaultStyle.signature,
          }
        : {
            greeting: account?.defaultReplyGreeting ?? null,
            signature: account?.defaultReplySignature ?? null,
          },
      senders,
    },
  }
}

/** Persist account defaults and a single sender-specific learned profile. */
export async function saveAccountParsingDefaults(
  accountId: string,
  defaults: {
    greeting: string | null
    signature: string | null
    parsing: ParsingPreferences
  },
): Promise<void> {
  // Sanitised here, at the store, so a rich signature cannot be persisted in a
  // form the send path would have to trust.
  const signature = sanitizeSignatureForSave(defaults.signature)
  await withWriteLock(async () => {
    await db
      .update(accounts)
      .set({
        defaultReplyGreeting: defaults.greeting,
        defaultReplySignature: signature,
        defaultStripQuotedHistory: defaults.parsing.stripQuotedHistory,
        defaultStripGreeting: defaults.parsing.stripGreeting,
        defaultStripSignature: defaults.parsing.stripSignature,
        updatedAt: new Date(),
      })
      .where(eq(accounts.id, accountId))
  })
}

/** Persist one sender-specific parsing and reply-style profile. */
export async function saveParsingProfile(
  accountId: string,
  senderEmail: string,
  profile: SenderProfileSettings,
): Promise<void> {
  const email = senderEmail.trim().toLowerCase()
  const id = `${accountId}:${email}`
  if (!email || email === accountId.trim().toLowerCase()) {
    throw new Error('Cannot save a sender profile for the account owner.')
  }
  await withWriteLock(async () => {
    await db.transaction(async (tx) => {
      await tx
        .insert(senderProfiles)
        .values({
          id,
          accountId,
          senderEmail: email,
          stripQuotedHistory: profile.stripQuotedHistory,
          stripGreeting: profile.stripGreeting,
          stripSignature: profile.stripSignature,
          useAccountParsingDefaults: profile.useAccountParsingDefaults,
          replyStyleEnabled: profile.replyStyleEnabled,
          replyStyleId: profile.replyStyleId ?? null,
          replyGreeting: profile.replyGreeting,
          replySignature: profile.replySignature,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: senderProfiles.id,
          set: {
            stripQuotedHistory: profile.stripQuotedHistory,
            stripGreeting: profile.stripGreeting,
            stripSignature: profile.stripSignature,
            useAccountParsingDefaults: profile.useAccountParsingDefaults,
            replyStyleEnabled: profile.replyStyleEnabled,
            replyStyleId: profile.replyStyleId ?? null,
            replyGreeting: profile.replyGreeting,
            replySignature: profile.replySignature,
            updatedAt: new Date(),
          },
        })
    })
  })
}

/**
 * Mark one sender as replyable or not — the user's own answer, per sender.
 *
 * Insert-or-update rather than a plain update, because a sender the user has
 * never tuned has no row at all. The insert therefore has to say "inherit the
 * account's parsing defaults" instead of leaving the schema's own defaults to
 * apply: those are `true` for each strip flag, so writing them would quietly
 * start stripping quoted history for a sender whose mail the account is set up to
 * keep intact. Marking a sender changes exactly one thing.
 *
 * Only `replyable` is written on conflict, so a sender who already has parsing or
 * reply-style settings keeps every one of them.
 */
export async function setSenderReplyable(
  accountId: string,
  senderEmail: string,
  replyable: boolean,
): Promise<void> {
  const email = senderEmail.trim().toLowerCase()
  // Silent rather than throwing, like `recordSenderSignal`: neither the account
  // owner's own address nor a thread with no other party can be a sender to
  // mark, and an action that arrived with one has nothing to apply.
  if (!email || email === accountId.trim().toLowerCase()) return

  const id = `${accountId}:${email}`

  await withWriteLock(async () => {
    await db
      .insert(senderProfiles)
      .values({
        id,
        accountId,
        senderEmail: email,
        useAccountParsingDefaults: true,
        replyable,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: senderProfiles.id,
        set: { replyable, updatedAt: new Date() },
      })
  })
}

/**
 * Senders the user has marked as ones a reply cannot reach.
 *
 * A plain set of addresses, read once per sync and passed down the batch, for the
 * same reason `listIgnoredSenders` is: the decision path runs per thread and must
 * not ask the same question once per row.
 */
export async function listUnreplyableSenders(
  accountId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ senderEmail: senderProfiles.senderEmail })
    .from(senderProfiles)
    .where(
      and(
        eq(senderProfiles.accountId, accountId),
        eq(senderProfiles.replyable, false),
      ),
    )

  return new Set(rows.map((row) => row.senderEmail.trim().toLowerCase()))
}

/** One sender the user has actually received mail from. */
export type IncomingSender = {
  /** Normalised, which is the form the can't-reply list stores. */
  email: string
  /** Display name, when any message from them carried one. */
  name: string | null
  /** Newest message from them — the ordering key, and a "when" hint. */
  lastMessageAt: Date
}

/**
 * Senders the user has actually received from, newest first.
 *
 * The quick half of the can't-reply list: addresses that can be recognised and
 * clicked rather than recalled and typed. Read from the stored messages, because
 * a thread's counterpart is `otherPartyOf`'s answer per *thread* and what this
 * wants is every address that has written at all.
 *
 * Only threads that still show a reply box are considered, and that single filter
 * does three jobs: a sender already marked is excluded (the sweep sets all of
 * their threads to `replyable = false`), a machine sender is excluded (their
 * threads are already unanswerable without anyone being asked), and the list can
 * never offer an address that marking would do nothing for. The user's own
 * addresses are filtered separately, because a thread between two of their
 * mailboxes has a non-owner side that is still theirs.
 *
 * `ownerEmails` is normalised here rather than trusted, so a caller does not have
 * to remember that the comparison is on lowercased addresses.
 */
export async function listIncomingSenders(
  accountId: string,
  ownerEmails: ReadonlySet<string>,
  limit = 8,
): Promise<IncomingSender[]> {
  const rows = await db
    .select({ from: messagesTable.from, sentAt: messagesTable.sentAt })
    .from(messagesTable)
    .innerJoin(
      conversations,
      eq(conversations.id, messagesTable.conversationId),
    )
    .where(
      and(
        eq(conversations.accountId, accountId),
        eq(messagesTable.isFromAccountOwner, false),
        eq(conversations.replyable, true),
      ),
    )

  const owners = new Set(
    [...ownerEmails].map((email) => email.trim().toLowerCase()),
  )

  // Grouped here rather than in SQL: `from` is a JSON participant, and the name
  // has to survive a newer message that omits it.
  const byEmail = new Map<string, IncomingSender>()
  for (const row of rows) {
    const email = row.from.email.trim().toLowerCase()
    if (!email || owners.has(email)) continue

    const name = row.from.name?.trim() || null
    const existing = byEmail.get(email)
    if (!existing) {
      byEmail.set(email, { email, name, lastMessageAt: row.sentAt })
      continue
    }

    if (row.sentAt > existing.lastMessageAt) existing.lastMessageAt = row.sentAt
    // First non-empty name wins, so a bare address on the newest message does not
    // erase what an earlier one knew.
    if (!existing.name && name) existing.name = name
  }

  return [...byEmail.values()]
    .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime())
    .slice(0, limit)
}

/**
 * Apply a sender's replyability to every thread already stored from them.
 *
 * The decision layer covers new and re-decided mail, which leaves the threads the
 * user is looking at right now untouched — so this sweep runs on the click. It
 * reads the account's messages rather than loading whole conversations
 * (`listConversations` re-parses every body) because it sits behind a button.
 *
 * A thread's sender is `otherPartyOf`'s, so the sweep agrees with the decision
 * path about which address a thread belongs to. Machine mail keeps its own veto:
 * taking a mark back can never hand a composer to a `noreply@` address.
 *
 * Returns how many rows actually changed, so a caller can tell "nothing to do"
 * from "done" — and so a test can assert on the effect.
 */
export async function setReplyableForSender(
  accountId: string,
  senderEmail: string,
  replyable: boolean,
): Promise<number> {
  const email = senderEmail.trim().toLowerCase()
  if (!email) return 0

  const rows = await db
    .select({
      conversationId: messagesTable.conversationId,
      currentReplyable: conversations.replyable,
      from: messagesTable.from,
      isFromOwner: messagesTable.isFromAccountOwner,
      sentAt: messagesTable.sentAt,
    })
    .from(messagesTable)
    .innerJoin(
      conversations,
      eq(conversations.id, messagesTable.conversationId),
    )
    .where(eq(conversations.accountId, accountId))

  const byConversation = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = byConversation.get(row.conversationId)
    if (list) list.push(row)
    else byConversation.set(row.conversationId, [row])
  }

  const target = new Map<string, boolean>()
  // `rowId` rather than `conversationId`: that name is the id builder imported
  // above, and shadowing it here is how a row id gets mistaken for a derived key.
  for (const [rowId, messages] of byConversation) {
    // Ordered here rather than in SQL: `otherPartyOf` reads the *newest* message
    // not written by the user, and the join comes back in whatever order the
    // table happens to hold.
    const ordered = [...messages].sort(
      (a, b) => a.sentAt.getTime() - b.sentAt.getTime(),
    )
    if (otherPartyOf({ messages: ordered }) !== email) continue

    const next = replyable && !isAutomatedThread(ordered, accountId)
    // The column is per conversation, so any row of the group carries it.
    if (next === messages[0]?.currentReplyable) continue
    target.set(rowId, next)
  }

  if (target.size === 0) return 0

  await withWriteLock(async () => {
    // Two statements, one per value, because the account's threads can hold both
    // and a single `IN` list would have to be split anyway.
    for (const value of [false, true]) {
      const ids = [...target]
        .filter(([, next]) => next === value)
        .map(([id]) => id)
      if (ids.length === 0) continue

      await db
        .update(conversations)
        .set({ replyable: value, updatedAt: new Date() })
        .where(
          and(
            eq(conversations.accountId, accountId),
            inArray(conversations.id, ids),
          ),
        )
    }
  })

  return target.size
}

/** Record a decision for audit, alongside the conversation's current values. */
export async function recordDecision(
  conversation: Conversation,
  decision: Decision,
): Promise<void> {
  await withWriteLock(async () => {
    await db.insert(decisions).values({
      id: `${conversation.id}:${Date.now()}`,
      conversationId: conversation.id,
      // The stages that produced this row, in order (e.g. `rules+jev+llm`).
      provider: decision.providers.join('+'),
      state: decision.state,
      importance: decision.importance,
      urgency: decision.urgency,
      requiresReply: decision.requiresReply,
      // `intent` is user-owned: the decision layer does not produce it, so the
      // audit row records whatever the conversation currently carries.
      intent: conversation.intent,
      topic: decision.topic,
      reasoning: decision.reasoning,
      decidedAt: new Date(),
    })
  })
}

/** List conversations for an account, newest activity first. */
export async function listConversations(
  accountId: string,
  opts: { includeArchived?: boolean; includeAllFolders?: boolean } = {},
): Promise<Conversation[]> {
  const rows = await db
    .select()
    .from(conversations)
    .where(eq(conversations.accountId, accountId))
    .orderBy(desc(conversations.lastMessageAt))

  // The normal inbox read is inbox-only: archive, spam and deleted mail are
  // places the user goes on purpose, not rows that belong in the triage list.
  // `includeAllFolders` is for the callers that must see every stored row — the
  // folder counts and the re-decide sweep.
  const filtered = opts.includeAllFolders
    ? rows
    : opts.includeArchived
      ? rows.filter((r) => r.folder === 'inbox' || r.folder === 'archive')
      : rows.filter((r) => r.folder === 'inbox')

  return Promise.all(filtered.map(rowToConversation))
}

/**
 * Gmail thread ids already stored for an account.
 *
 * Exists for the maintenance script that re-fetches threads after a parsing
 * change. Ids come from here rather than from a `newer_than:` search because a
 * date window only covers mail still inside it — threads the app already shows
 * drop out of the window purely by ageing.
 *
 * `onlyMissingHtml` narrows to threads that still have a message with no stored
 * HTML, which is what a rendering fix needs re-fetched.
 */
export async function getStoredThreadIds(
  ownerEmail: string,
  opts: { onlyMissingHtml?: boolean } = {},
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ providerThreadId: conversations.providerThreadId })
    .from(conversations)
    .where(eq(conversations.accountId, ownerEmail))

  if (!opts.onlyMissingHtml) return rows.map((r) => r.providerThreadId)

  // `notExists` rather than a left join + null check: the subquery keeps this to
  // one round trip and states the intent directly.
  const lackingHtml = await db
    .selectDistinct({ conversationId: messagesTable.conversationId })
    .from(messagesTable)
    .where(
      and(
        isNull(messagesTable.bodyHtml),
        inArray(
          messagesTable.conversationId,
          rows.map((r) => conversationId(ownerEmail, r.providerThreadId)),
        ),
      ),
    )

  const missing = new Set(lackingHtml.map((r) => r.conversationId))

  return rows
    .map((r) => r.providerThreadId)
    .filter((threadId) => missing.has(conversationId(ownerEmail, threadId)))
}

/**
 * Find a conversation by thread id in *any* connected account.
 *
 * Thread ids are mailbox-scoped and the inbox can span several accounts, so the
 * conversation view cannot be scoped to one session account any more — the row
 * the user clicked belongs to whichever mailbox owns it. The account id comes
 * back alongside the conversation because the reply and the sender profile both
 * need to know whose mailbox they are working in.
 */
/**
 * The mailboxes this user owns.
 *
 * Empty for a signed-out or unknown user, which makes every query below return
 * nothing rather than everything — the failure direction that matters.
 */
async function ownedAccountIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.userId, userId.toLowerCase()))

  return rows.map((row) => row.id)
}

export async function getConversationByThreadId(
  userId: string,
  providerThreadId: string,
): Promise<{ accountId: string; conversation: Conversation } | null> {
  const owned = await ownedAccountIds(userId)
  if (owned.length === 0) return null

  const row = await db.query.conversations.findFirst({
    where: and(
      eq(conversations.providerThreadId, providerThreadId),
      inArray(conversations.accountId, owned),
    ),
  })
  if (!row) return null

  return {
    accountId: row.accountId,
    conversation: await rowToConversation(row),
  }
}

/**
 * Every stored conversation connected to a thread by a shared `Message-ID`,
 * across all accounts — the cluster the inbox merges into one row.
 *
 * A thread id resolves to *one* mailbox's copy, and that copy is not always the
 * whole conversation. Gmail does not guarantee it threads a message the same way
 * in the sender's and recipient's mailboxes: a message sent between two of the
 * user's own accounts can live in a nine-message thread in one mailbox and as
 * several single-message threads in the other. Rendering only the thread id's
 * conversation therefore showed a fragment and hid the rest — so the detail view
 * has to resolve the same Message-ID-connected component the inbox merges.
 *
 * Walked transitively (BFS over message ids) rather than one hop, because the
 * fragments only link to each other through the shared ids they carry.
 */
export async function getConversationClusterByThreadId(
  userId: string,
  providerThreadId: string,
): Promise<AccountConversation[] | null> {
  // Scoped to the reader's mailboxes, and the scope is applied to every hop of
  // the walk — not only to the seed. Thread ids and `Message-ID`s are global
  // values: two people on one install can perfectly well both have received the
  // same message, and walking a shared id without the owner filter would fold a
  // stranger's copy of it into this user's conversation.
  const owned = await ownedAccountIds(userId)
  if (owned.length === 0) return null

  const seed = await db.query.conversations.findFirst({
    where: and(
      eq(conversations.providerThreadId, providerThreadId),
      inArray(conversations.accountId, owned),
    ),
  })
  if (!seed) return null

  const visited = new Set<string>([seed.id])
  let frontier = [seed.id]

  while (frontier.length > 0) {
    const ids = frontier
    frontier = []

    const messageRows = await db
      .selectDistinct({
        internetMessageId: messagesTable.internetMessageId,
        inReplyTo: messagesTable.inReplyTo,
        referenceIds: messagesTable.referenceIds,
      })
      .from(messagesTable)
      .where(inArray(messagesTable.conversationId, ids))
    const messageIds = messageRows
      .map((row) => row.internetMessageId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)

    if (messageIds.length === 0) continue

    // Two directions, because the seed can be either side of the reply:
    //
    // - the frontier holds the sent message: find the reply whose `In-Reply-To`
    //   or `References` names one of these ids;
    // - the frontier holds the reply: follow its own references back to the
    //   message it answers.
    //
    // Providers do not always put both in the same thread id, and this is the
    // only link between them when they do not.
    const parentIds = new Set<string>()
    for (const row of messageRows) {
      for (const id of replyReferenceIds({
        inReplyTo: row.inReplyTo,
        references: row.referenceIds,
      })) {
        if (id.length > 0) parentIds.add(id)
      }
    }

    const linkedConditions = [
      inArray(messagesTable.internetMessageId, messageIds),
      inArray(messagesTable.inReplyTo, messageIds),
    ]
    if (parentIds.size > 0) {
      linkedConditions.push(
        inArray(messagesTable.internetMessageId, [...parentIds]),
      )
    }
    // `references` is a JSON array; `In-Reply-To` covers the common direct
    // reply, while this catches a client that only filled the longer chain.
    linkedConditions.push(
      sql`EXISTS (
        SELECT 1 FROM json_each(${messagesTable.referenceIds})
        WHERE json_each.value IN (${sql.join(
          messageIds.map((id) => sql`${id}`),
          sql`, `,
        )})
      )`,
    )

    const neighbours = await db
      .selectDistinct({ conversationId: messagesTable.conversationId })
      .from(messagesTable)
      .innerJoin(
        conversations,
        eq(conversations.id, messagesTable.conversationId),
      )
      .where(
        and(inArray(conversations.accountId, owned), or(...linkedConditions)),
      )

    for (const { conversationId: neighbourId } of neighbours) {
      if (visited.has(neighbourId)) continue
      visited.add(neighbourId)
      frontier.push(neighbourId)
    }
  }

  const rows = await db
    .select()
    .from(conversations)
    .where(
      and(
        inArray(conversations.id, [...visited]),
        inArray(conversations.accountId, owned),
      ),
    )

  const exact: AccountConversation[] = await Promise.all(
    rows.map(async (row) => ({
      accountId: row.accountId,
      conversation: await rowToConversation(row),
    })),
  )

  // The walk above only follows a shared Message-ID. A provider that omitted the
  // header leaves a copy with a synthetic id, so the inbox's identity fallback
  // would show one conversation while this lookup still returned half of it —
  // the exact failure the message-level merge exists to prevent. Expand the
  // cluster with the same conservative test, and only across accounts: two
  // threads in one mailbox with the same subject are still two threads.
  const known = new Map<
    string,
    { accountId: string; identity: ThreadIdentity }
  >()
  for (const entry of exact) {
    const identity = threadIdentity(entry.conversation)
    if (identity) {
      known.set(entry.conversation.id, {
        accountId: entry.accountId,
        identity,
      })
    }
  }
  if (known.size === 0) return exact

  const added: AccountConversation[] = []
  // A third mailbox's copy can be the bridge to a fourth, so keep walking while
  // a round finds something new. The `visited` set makes this terminate.
  let pending = [...known.values()].map((entry) => entry.identity)
  while (pending.length > 0) {
    const candidates = new Set<string>()
    for (const identity of pending) {
      const rowsAtIdentity = await db
        .selectDistinct({ id: conversations.id })
        .from(messagesTable)
        .innerJoin(
          conversations,
          eq(conversations.id, messagesTable.conversationId),
        )
        .where(
          and(
            inArray(conversations.accountId, owned),
            // The first message's sender is stored as JSON, and the addresses
            // are deliberately plain text; only the subject and body are
            // encrypted. The time window keeps this an index-sized candidate
            // set, and the identity check below makes the final decision.
            sql`lower(trim(json_extract(${messagesTable.from}, '$.email'))) = ${identity.firstFrom}`,
            between(
              messagesTable.sentAt,
              new Date(identity.firstAt - THREAD_IDENTITY_WINDOW_MS),
              new Date(identity.firstAt + THREAD_IDENTITY_WINDOW_MS),
            ),
          ),
        )

      for (const row of rowsAtIdentity) {
        if (!visited.has(row.id)) candidates.add(row.id)
      }
    }

    pending = []
    if (candidates.size === 0) break

    const candidateRows = await db
      .select()
      .from(conversations)
      .where(
        and(
          inArray(conversations.id, [...candidates]),
          inArray(conversations.accountId, owned),
        ),
      )

    for (const row of candidateRows) {
      visited.add(row.id)
      const conversation = await rowToConversation(row)
      const identity = threadIdentity(conversation)
      if (!identity) continue

      const matches = [...known.values()].some(
        (knownEntry) =>
          knownEntry.accountId !== row.accountId &&
          sameThreadIdentity(knownEntry.identity, identity),
      )
      if (!matches) continue

      added.push({ accountId: row.accountId, conversation })
      known.set(conversation.id, { accountId: row.accountId, identity })
      pending.push(identity)
    }
  }

  // Same-mailbox replies that the provider split into their own thread and whose
  // reply headers were not stored (mail synced before those columns existed).
  // The inbox now joins these by subject, recipient and time; the detail view
  // has to find the same partner or a merged row opens to half the conversation.
  let sameAccountFrontier = [...known.entries()].map(([id, entry]) => ({
    id,
    ...entry,
  }))
  while (sameAccountFrontier.length > 0) {
    const next: typeof sameAccountFrontier = []

    for (const entry of sameAccountFrontier) {
      const windowStart = entry.identity.subjectIsReply
        ? entry.identity.firstAt - REPLY_LINK_WINDOW_MS
        : entry.identity.firstAt - 5 * 60_000
      const windowEnd = entry.identity.subjectIsReply
        ? entry.identity.firstAt + 5 * 60_000
        : entry.identity.firstAt + REPLY_LINK_WINDOW_MS

      // A reply is found by the address it was sent to; a parent is found by the
      // people it addressed, one of whom is the reply's sender.
      const addressed = entry.identity.subjectIsReply
        ? [entry.identity.firstFrom]
        : entry.identity.firstRecipients
      if (addressed.length === 0) continue

      const addressMatch = or(
        ...addressed.flatMap((email) => [
          sql`lower(trim(json_extract(${messagesTable.from}, '$.email'))) = ${email}`,
          sql`EXISTS (
            SELECT 1 FROM json_each(${messagesTable.to})
            WHERE lower(trim(json_extract(json_each.value, '$.email'))) = ${email}
          )`,
          sql`EXISTS (
            SELECT 1 FROM json_each(${messagesTable.cc})
            WHERE lower(trim(json_extract(json_each.value, '$.email'))) = ${email}
          )`,
        ]),
      )

      const candidates = await db
        .selectDistinct({ conversationId: messagesTable.conversationId })
        .from(messagesTable)
        .innerJoin(
          conversations,
          eq(conversations.id, messagesTable.conversationId),
        )
        .where(
          and(
            eq(conversations.accountId, entry.accountId),
            between(
              messagesTable.sentAt,
              new Date(windowStart),
              new Date(windowEnd),
            ),
            addressMatch,
          ),
        )

      const candidateIds = candidates
        .map((row) => row.conversationId)
        .filter((id) => !visited.has(id))
      if (candidateIds.length === 0) continue

      const candidateRows = await db
        .select()
        .from(conversations)
        .where(
          and(
            inArray(conversations.id, candidateIds),
            eq(conversations.accountId, entry.accountId),
          ),
        )

      const matching: Array<{
        row: (typeof candidateRows)[number]
        conversation: Conversation
        identity: ThreadIdentity
      }> = []
      for (const row of candidateRows) {
        const conversation = await rowToConversation(row)
        const identity = threadIdentity(conversation)
        if (!identity) continue

        const matches = entry.identity.subjectIsReply
          ? sameThreadReply(entry.identity, identity)
          : sameThreadReply(identity, entry.identity)
        if (matches) matching.push({ row, conversation, identity })
      }

      // A reply with two possible parents is ambiguous, exactly as it is in the
      // inbox merge; do not pick one just for the detail view.
      if (entry.identity.subjectIsReply && matching.length !== 1) continue

      for (const { row, conversation, identity } of matching) {
        if (visited.has(row.id)) continue
        visited.add(row.id)
        added.push({ accountId: row.accountId, conversation })
        known.set(conversation.id, { accountId: row.accountId, identity })
        next.push({ id: conversation.id, accountId: row.accountId, identity })
      }
    }

    sameAccountFrontier = next
  }

  return [...exact, ...added]
}

/** Fetch one conversation with its messages and attachments. */
export async function getConversation(
  accountId: string,
  providerThreadId: string,
): Promise<Conversation | null> {
  const id = conversationId(accountId, providerThreadId)

  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, id),
  })

  if (!row) return null

  return rowToConversation(row)
}

/**
 * Set the user's goal.
 *
 * This is the one field the user owns outright — no decision layer writes it.
 */
export async function setGoal(
  accountId: string,
  providerThreadId: string,
  goal: string | null,
): Promise<void> {
  await setConversationDetails(accountId, providerThreadId, { goal })
}

/**
 * Set a goal only while the thread still has none.
 *
 * Used for a goal inferred after the user replies. Checked and written under the
 * lock so a goal the user typed — or one an earlier inference wrote — cannot be
 * replaced by a model's reading of a later reply. The write is revisioned like
 * any other automatic context change, so it appears in recent changes and can be
 * undone. Returns the stored goal and its revision, or null when nothing was
 * written.
 */
export async function setGoalIfUnset(
  userId: string,
  accountId: string,
  providerThreadId: string,
  goal: string,
): Promise<{ goal: string; revisionId: string } | null> {
  const owner = userId.trim().toLowerCase()
  const value = goal.trim()
  if (!owner || !value) return null

  const id = conversationId(accountId, providerThreadId)

  return withWriteLock(() =>
    db.transaction(async (tx) => {
      const existing = await tx.query.conversations.findFirst({
        where: eq(conversations.id, id),
        columns: { goal: true },
      })
      if (!existing || existing.goal) return null

      await tx
        .update(conversations)
        .set({ goal: value, updatedAt: new Date() })
        .where(eq(conversations.id, id))

      const revisionId = randomUUID()
      await tx.insert(contextRevisions).values({
        id: revisionId,
        userId: owner,
        scope: 'conversation',
        target: id,
        field: 'goal',
        previousValue: null,
        nextValue: value,
        source: 'auto',
        threadId: providerThreadId,
      })

      return { goal: value, revisionId }
    }),
  )
}

/** Persist both user-owned conversation details under the SQLite write lock. */
export async function setConversationDetails(
  accountId: string,
  providerThreadId: string,
  details: { topic?: string | null; goal?: string | null },
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    await db
      .update(conversations)
      .set({ ...details, updatedAt: new Date() })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/** Persist a user-edited topic. */
export async function setTopic(
  accountId: string,
  providerThreadId: string,
  topic: string | null,
): Promise<void> {
  await setConversationDetails(accountId, providerThreadId, { topic })
}

/** Map a DB row back into the domain shape. */
async function rowToConversation(
  row: typeof conversations.$inferSelect,
): Promise<Conversation> {
  const [msgs, atts] = await Promise.all([
    db
      .select()
      .from(messagesTable)
      .where(eq(messagesTable.conversationId, row.id))
      .orderBy(messagesTable.sentAt),
    db.select().from(attachments).where(eq(attachments.conversationId, row.id)),
  ])

  const messages: ConversationMessage[] = msgs.map((m) => ({
    providerMessageId: m.providerMessageId,
    internetMessageId: m.internetMessageId,
    inReplyTo: m.inReplyTo,
    references: m.referenceIds,
    from: m.from,
    to: m.to,
    cc: m.cc,
    subject: m.subject,
    snippet: m.snippet,
    rawBodyText: m.rawBodyText,
    rawBodyHtml: m.rawBodyHtml,
    body: m.bodyText ?? '',
    bodyHtml: m.bodyHtml,
    greeting: m.greetingText,
    signature: m.signatureText,
    isFromOwner: m.isFromAccountOwner,
    sentAt: m.sentAt,
    detectedGreeting: m.detectedGreetingText ?? m.greetingText,
    detectedSignature: m.detectedSignatureText ?? m.signatureText,
    strippedGreeting: m.greetingText,
    strippedSignature: m.signatureText,
    strippedQuote: m.strippedQuote,
    replyGreeting: null,
    replySignature: null,
    parsingPreferences: {
      stripQuotedHistory: true,
      stripGreeting: true,
      stripSignature: true,
    },
  }))

  // A stored attachment points at a message by that message's *row* id. The
  // domain field is the message's own identity, which `saveConversation`
  // re-prefixes, so the row prefix is stripped here. Leaving it on broke two
  // things at once: the chat view matches attachments to messages by this value
  // (so no chip rendered), and re-saving — which is what re-analysis does —
  // wrote `<conversation>:<conversation>:<identity>`, a foreign key pointing at
  // no row, and the save failed outright.
  const messageRowPrefix = `${row.id}:`
  const conversationAttachments: ConversationAttachment[] = atts.map((a) => {
    const identity = a.messageId.startsWith(messageRowPrefix)
      ? a.messageId.slice(messageRowPrefix.length)
      : a.messageId

    return {
      providerMessageId: identity,
      messageId: identity,
      providerAttachmentId: a.providerAttachmentId,
      filename: a.filename,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      isInline: a.isInline,
      contentId: a.contentId,
    }
  })

  return {
    id: row.id,
    providerThreadId: row.providerThreadId,
    subject: row.subject,
    participants: row.participants,
    messages,
    attachments: conversationAttachments,
    folder: row.folder,
    state: row.state,
    isAutomated: row.isAutomated,
    replyable: row.replyable,
    awaitingReply: row.awaitingReply,
    requiresReply: row.requiresReply,
    importance: row.importance,
    urgency: row.urgency,
    intent: row.intent,
    messageCount: row.messageCount,
    attachmentCount: row.attachmentCount,
    lastMessageAt: row.lastMessageAt,
    topic: row.topic,
    goal: row.goal,
    // The pair is written together, so a missing timestamp would mean a row
    // from before this column existed. `lastMessageAt` is the honest stand-in
    // for "when they said it" there, and it keeps the call live rather than
    // silently discarding it.
    organizationGroupId: row.organizationGroupId ?? null,
    stateOverride: row.stateOverride
      ? {
          state: row.stateOverride,
          messageAt: row.stateOverrideMessageAt ?? row.lastMessageAt,
        }
      : null,
    importanceOverride: row.importanceOverride
      ? {
          importance: row.importanceOverride,
          messageAt: row.importanceOverrideMessageAt ?? row.lastMessageAt,
        }
      : null,
    seenAt: row.seenAt,
    // Null on a row written before the column existed; the callers that draw an
    // unread mark fall back to `seenAt` then, so an upgrade reads as before.
    unread: row.unread ?? null,
    // Not clamped to `lastMessageAt` here: a mark older than the newest message is
    // a thread that came back, and the reader has to see it as not done. The
    // clamping is `activeDone`'s job, so a caller that wants the raw stored mark
    // can still have it.
    done: row.doneAt
      ? {
          doneAt: row.doneAt,
          messageAt: row.doneMessageAt ?? row.lastMessageAt,
        }
      : null,
  }
}

/**
 * Store the user's own call on a conversation, or clear it.
 *
 * `state` is written alongside the override because the call is the state: every
 * reader of the list groups by that column, and a stored call the column
 * contradicts would show the thread exactly where the user just said it was not.
 * Clearing the call deliberately leaves the state alone — the caller re-decides,
 * which is the only thing that can say where the thread belongs now.
 *
 * Every correction is also written to `context_revisions`. Labels mean different
 * things to different people, and "the user moved this out of Needs action" is
 * the only evidence of what that label means to this one. The current row cannot
 * supply it after the fact — once the call is overwritten or cleared, the value
 * it replaced is gone — so it is recorded in the same transaction.
 */
export async function setStateOverride(
  accountId: string,
  providerThreadId: string,
  override: StateOverride | null,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    await db.transaction(async (tx) => {
      // Read before writing: the revision needs the value the call replaced, and
      // the update is what destroys it. `at(0)` rather than destructuring,
      // because the index form is typed `T` and hides the missing row from both
      // the checker and `no-unnecessary-condition`.
      const row = (
        await tx
          .select({
            userId: accounts.userId,
            state: conversations.state,
            stateOverride: conversations.stateOverride,
          })
          .from(conversations)
          .innerJoin(accounts, eq(accounts.id, conversations.accountId))
          .where(
            and(
              eq(conversations.id, id),
              eq(conversations.accountId, accountId),
            ),
          )
      ).at(0)

      await tx
        .update(conversations)
        .set({
          stateOverride: override?.state ?? null,
          stateOverrideMessageAt: override?.messageAt ?? null,
          ...(override ? { state: override.state } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
        )

      // A pick that agrees with where the thread already sits is not a
      // correction and teaches nothing, so it writes no row. Handing a thread
      // back (`nextValue: null`) is a correction: the call being removed is the
      // previous value.
      if (!row?.userId) return
      const previousValue = (override ? row.state : row.stateOverride) ?? null
      const nextValue = override?.state ?? null
      if (previousValue === nextValue) return

      await tx.insert(contextRevisions).values({
        id: randomUUID(),
        userId: row.userId,
        scope: 'conversation',
        target: id,
        field: 'state',
        previousValue,
        nextValue,
        source: 'user',
        threadId: providerThreadId,
        createdAt: new Date(),
      })
    })
  })
}

/**
 * File a conversation under one of the user's custom labels, or hand it back to
 * the rules with `null`.
 *
 * Only the column changes. The state, the Done mark and what has been read are
 * untouched: moving a thread between labels is a filing decision, not a claim
 * about what the mail needs.
 */
export async function setOrganizationGroup(
  accountId: string,
  providerThreadId: string,
  organizationGroupId: string | null,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    await db
      .update(conversations)
      .set({ organizationGroupId, updatedAt: new Date() })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/**
 * Move a stored conversation to another folder.
 *
 * The provider owns the folder after a sync, so this is only for the immediate
 * local half of an action the provider has already accepted — the next sync
 * agrees because the labels changed too.
 */
export async function setConversationFolder(
  accountId: string,
  providerThreadId: string,
  folder: MailFolder,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    await db
      .update(conversations)
      .set({ folder, updatedAt: new Date() })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/**
 * Store the user's own score for a conversation, or clear it.
 *
 * `importance` is written alongside the override because every reader of the list
 * sorts and displays by that column: a score that only lived in the override would
 * make the user's number wait for a re-decide to appear. Clearing leaves the
 * column alone — the caller re-decides, which is what can put the model's number
 * back.
 */
export async function setImportanceOverride(
  accountId: string,
  providerThreadId: string,
  override: ImportanceOverride | null,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    await db
      .update(conversations)
      .set({
        importanceOverride: override?.importance ?? null,
        importanceOverrideMessageAt: override?.messageAt ?? null,
        ...(override ? { importance: override.importance } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/**
 * Everything about a conversation that belongs to the user rather than to Gmail.
 *
 * One read for all three, because all three exist for the same reason and are
 * needed by the same two callers: a thread rebuilt from Gmail carries no memory
 * of what the user said or read, so the row is the only place those answers live,
 * and every rebuild has to put them back before saving. A single query also means
 * a rebuild cannot pick up one of them and drop another.
 */
export type StoredUserFields = {
  stateOverride: StateOverride | null
  importanceOverride: ImportanceOverride | null
  organizationGroupId: string | null
  seenAt: Date | null
  done: DoneMark | null
  /**
   * The folder the row was in. Carried back on a rebuild so a sent reply on an
   * archived or spam thread does not silently drop it into the inbox.
   */
  folder: MailFolder
}

/**
 * The user-owned fields of one conversation, exactly as stored.
 *
 * `stateOverride` and `done` come back even when the thread has outrun them — the
 * clamping belongs to `activeStateOverride` and `activeDone`, and doing it here
 * would silently discard a mark that a later sync might yet agree with.
 */
export async function getStoredUserFields(
  accountId: string,
  providerThreadId: string,
): Promise<StoredUserFields> {
  const rows = await db
    .select({
      stateOverride: conversations.stateOverride,
      stateOverrideMessageAt: conversations.stateOverrideMessageAt,
      importanceOverride: conversations.importanceOverride,
      importanceOverrideMessageAt: conversations.importanceOverrideMessageAt,
      organizationGroupId: conversations.organizationGroupId,
      folder: conversations.folder,
      seenAt: conversations.seenAt,
      doneAt: conversations.doneAt,
      doneMessageAt: conversations.doneMessageAt,
      lastMessageAt: conversations.lastMessageAt,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId(accountId, providerThreadId)))
    .limit(1)

  const found = rows.at(0)
  if (!found)
    return {
      stateOverride: null,
      importanceOverride: null,
      organizationGroupId: null,
      seenAt: null,
      done: null,
      folder: 'inbox',
    }

  return {
    stateOverride: found.stateOverride
      ? {
          state: found.stateOverride,
          messageAt: found.stateOverrideMessageAt ?? found.lastMessageAt,
        }
      : null,
    importanceOverride: found.importanceOverride
      ? {
          importance: found.importanceOverride,
          messageAt: found.importanceOverrideMessageAt ?? found.lastMessageAt,
        }
      : null,
    seenAt: found.seenAt,
    folder: found.folder,
    organizationGroupId: found.organizationGroupId ?? null,
    done: found.doneAt
      ? {
          doneAt: found.doneAt,
          messageAt: found.doneMessageAt ?? found.lastMessageAt,
        }
      : null,
  }
}

/**
 * The stored call on one conversation, live or not. A view of the read above.
 *
 * A caller that also has to preserve reading and the Done mark should use
 * `getStoredUserFields` instead of this, so a rebuild never carries one of the
 * user's answers and drops another.
 */
export async function getStateOverride(
  accountId: string,
  providerThreadId: string,
): Promise<StateOverride | null> {
  return (await getStoredUserFields(accountId, providerThreadId)).stateOverride
}

/**
 * Record that the user has seen this thread, up to a given message.
 *
 * Called when the conversation opens. The high-water mark only ever moves
 * forward, so opening an old thread cannot un-read newer mail, and the value the
 * *client* saw is what is written rather than the row's newest message: mail that
 * synced in between is not mail they have read, and marking it seen would lose
 * it.
 *
 * Nothing else changes. In particular the state and the Done mark are untouched —
 * reading a thread is not dealing with it, which is the whole reason "done" is
 * stored separately.
 */
export async function markConversationSeen(
  accountId: string,
  providerThreadId: string,
  seenThrough: Date,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    const rows = await db
      .select({ seenAt: conversations.seenAt })
      .from(conversations)
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
      .limit(1)

    const current = rows.at(0)?.seenAt ?? null
    if (current && current.getTime() >= seenThrough.getTime()) return

    await db
      .update(conversations)
      .set({ seenAt: seenThrough, updatedAt: new Date() })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/**
 * Store the mailbox's read flag for a thread, and keep the local mark in step.
 *
 * The two move together on purpose: the inbox reads `unread`, while the
 * conversation view draws its "new messages" divider from `seenAt`. Writing one
 * without the other would put a dot above a thread whose divider says it is all
 * read. Marking read sets the high-water mark to now; marking unread clears it,
 * so reopening the thread shows the whole thing as unread again.
 */
export async function setConversationUnread(
  accountId: string,
  providerThreadId: string,
  unread: boolean,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    await db
      .update(conversations)
      .set({
        unread,
        seenAt: unread ? null : new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/**
 * Mark a conversation done, or take the mark back.
 *
 * The thread's own `lastMessageAt` is what is stored alongside the mark, not
 * anything from the caller: the mark means "the mail as it stands now is handled",
 * and a time supplied by the browser could be older than a message and make the
 * mark look current when it is not.
 *
 * As with the state override, taking the mark back does not re-decide anything.
 * The state was never changed by the mark, so there is nothing to restore.
 */
export async function setConversationDone(
  accountId: string,
  providerThreadId: string,
  done: boolean,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)

  await withWriteLock(async () => {
    const rows = await db
      .select({ lastMessageAt: conversations.lastMessageAt })
      .from(conversations)
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
      .limit(1)

    const found = rows.at(0)
    if (!found) return

    const now = new Date()
    await db
      .update(conversations)
      .set({
        doneAt: done ? now : null,
        doneMessageAt: done ? found.lastMessageAt : null,
        updatedAt: now,
      })
      .where(
        and(eq(conversations.id, id), eq(conversations.accountId, accountId)),
      )
  })
}

/** What the user most recently did with mail from one sender. */
export type SenderSignal = 'ignored' | 'restored'

/**
 * Remember that the user filed a sender away, or brought one back.
 *
 * Deliberately only the timestamp: the *latest* signal is the one that counts
 * (see `listIgnoredSenders`), so there is no history to keep and no counter to
 * get out of step with what the user actually did.
 */
export async function recordSenderSignal(
  accountId: string,
  senderEmail: string,
  signal: SenderSignal,
): Promise<void> {
  const email = senderEmail.trim().toLowerCase()
  if (!email || email === accountId.trim().toLowerCase()) return

  const now = new Date()
  const id = `${accountId}:${email}`

  await withWriteLock(async () => {
    await db
      .insert(senderSignals)
      .values({
        id,
        accountId,
        senderEmail: email,
        ignoredAt: signal === 'ignored' ? now : null,
        restoredAt: signal === 'restored' ? now : null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: senderSignals.id,
        set:
          signal === 'ignored'
            ? { ignoredAt: now, updatedAt: now }
            : { restoredAt: now, updatedAt: now },
      })
  })
}

/**
 * Senders whose mail the user has filed away, and not brought back.
 *
 * A restore only counts until the next ignore: the user telling the app "this
 * one matters" is about the sender as a whole, so it switches the learning off
 * rather than being weighed against it. Reading it this way is what keeps the
 * button honest — the alternative, a net count, makes bringing a thread back do
 * nothing for a sender with several ignores behind it.
 */
export async function listIgnoredSenders(
  accountId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({
      senderEmail: senderSignals.senderEmail,
      ignoredAt: senderSignals.ignoredAt,
      restoredAt: senderSignals.restoredAt,
    })
    .from(senderSignals)
    .where(eq(senderSignals.accountId, accountId))

  const ignored = new Set<string>()
  for (const row of rows) {
    if (!row.ignoredAt) continue
    if (row.restoredAt && row.restoredAt >= row.ignoredAt) continue
    ignored.add(row.senderEmail.trim().toLowerCase())
  }

  return ignored
}

/** Delete a conversation and its children. */
export async function deleteConversation(
  accountId: string,
  providerThreadId: string,
): Promise<void> {
  const id = conversationId(accountId, providerThreadId)
  await db.delete(conversations).where(eq(conversations.id, id))
}

/** Count conversations by state, for the inbox sidebar. */
export async function countByState(
  accountId: string,
): Promise<Record<string, number>> {
  const rows = await db
    .select({ state: conversations.state, count: conversations.id })
    .from(conversations)
    .where(eq(conversations.accountId, accountId))

  const counts: Record<string, number> = {}
  for (const r of rows) {
    counts[r.state] = (counts[r.state] ?? 0) + 1
  }
  return counts
}

/** Fetch many conversations by Gmail thread id. */
export async function getByThreadIds(
  accountId: string,
  threadIds: string[],
): Promise<Conversation[]> {
  if (threadIds.length === 0) return []

  const ids = threadIds.map((t) => conversationId(accountId, t))
  const rows = await db
    .select()
    .from(conversations)
    .where(inArray(conversations.id, ids))

  return Promise.all(rows.map(rowToConversation))
}

/**
 * One attachment row, with everything needed to fetch its bytes.
 *
 * `accountId` is the mailbox to ask Gmail for it, and `id` is the row's own key
 * so the download can record where the file landed.
 */
export type StoredAttachment = {
  id: string
  accountId: string
  providerThreadId: string
  providerAttachmentId: string
  filename: string
  mimeType: string
  sizeBytes: number
  isInline: boolean
  contentId: string | null
  localPath: string | null
}

/**
 * Find one stored attachment by the two ids the chat view holds.
 *
 * The thread id is mailbox-scoped, so the account comes back with it — the
 * download needs it to build a Gmail client. Resolved through the conversation
 * rather than from a stored account column because an attachment's row does not
 * repeat its account, and the conversation already knows it.
 */
export async function getStoredAttachment(
  userId: string,
  providerThreadId: string,
  providerAttachmentId: string,
): Promise<StoredAttachment | null> {
  const owned = await ownedAccountIds(userId)
  if (owned.length === 0) return null

  const rows = await db
    .select({ attachment: attachments, accountId: conversations.accountId })
    .from(attachments)
    .innerJoin(conversations, eq(conversations.id, attachments.conversationId))
    .where(
      and(
        eq(conversations.providerThreadId, providerThreadId),
        eq(attachments.providerAttachmentId, providerAttachmentId),
        inArray(conversations.accountId, owned),
      ),
    )
    .limit(1)

  // `.at(0)` rather than `[0]`: the index form is typed as always-present, which
  // hides the real "no such attachment" case.
  const found = rows.at(0)
  if (!found) return null

  const row = found.attachment
  return {
    id: row.id,
    accountId: found.accountId,
    providerThreadId,
    providerAttachmentId: row.providerAttachmentId,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    isInline: row.isInline,
    contentId: row.contentId,
    localPath: row.localPath,
  }
}

/**
 * Record the on-disk path for a downloaded attachment.
 *
 * Kept separate from `saveConversation` because attachments are fetched lazily —
 * a conversation is persisted long before anyone needs its files.
 */
export async function setAttachmentLocalPath(
  attachmentRowId: string,
  localPath: string,
): Promise<void> {
  await withWriteLock(async () => {
    await db
      .update(attachments)
      .set({ localPath })
      .where(eq(attachments.id, attachmentRowId))
  })
}

/** Conversations in a given state, newest first. Used for the grouped inbox. */
export async function listByState(
  accountId: string,
  state: Conversation['state'],
): Promise<Conversation[]> {
  const rows = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.accountId, accountId),
        eq(conversations.state, state),
      ),
    )
    .orderBy(desc(conversations.lastMessageAt))

  return Promise.all(rows.map(rowToConversation))
}
