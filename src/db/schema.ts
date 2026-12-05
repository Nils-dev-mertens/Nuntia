import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

import type { ConversationState } from '#/lib/conversation-state.ts'
import type { FeedbackStatus } from '#/lib/feedback/status.ts'
import type { FormQuestionType } from '#/lib/forms/types.ts'
import type { MailFolder } from '#/lib/mail-folders.ts'
import type { Provider } from '#/lib/mailbox/types.ts'
import type { SpamRuleField } from '#/lib/spam/fields.ts'

import { encryptedMatchText, encryptedText } from './encrypted-column.ts'

/**
 * Conversation state, re-exported for server code that already imports it from
 * here. The value itself lives in `#/lib/conversation-state.ts` because the UI
 * needs it and this module is server-only (see `./encrypted-column.ts`).
 */
export { CONVERSATION_STATES } from '#/lib/conversation-state.ts'
export type { ConversationState } from '#/lib/conversation-state.ts'

export const INTENTS = [
  'request',
  'response',
  'proposal',
  'update',
  'scheduling',
  'transactional',
  'promotion',
  'social',
  'unknown',
] as const

export type Intent = (typeof INTENTS)[number]

/**
 * The tests a label's rules may run against a thread.
 *
 * There is deliberately no `meaning` value. A label with no rules is the one the
 * decision model places, so "chosen by its meaning" is the *absence* of a test
 * rather than a test that never matches.
 */
export const ORGANIZATION_RULE_FIELDS = [
  'sender-email',
  'sender-domain',
  'subject-contains',
  'topic-contains',
  'state-is',
] as const

export type OrganizationRuleField = (typeof ORGANIZATION_RULE_FIELDS)[number]

/**
 * The two roles there are.
 *
 * `admin` may open `/admin`; `member` may not. Kept as a column rather than an
 * env-only allowlist so the first user on a fresh install can be promoted
 * without a restart, and so an operator page can name its owner. The env list
 * (`LUMEN_ADMIN_EMAILS`) stays as the break-glass override.
 */
export const USER_ROLES = ['admin', 'member'] as const

export type UserRole = (typeof USER_ROLES)[number]

/**
 * A person who signs in to this install.
 *
 * `id` is the lowercased email address, the same convention accounts use: it is
 * stable, already unique, and makes a session payload readable in a log without
 * a second lookup. Passwords are argon2id hashes (via `hash-wasm`); there is no
 * reset-by-email flow, so a lost password is replaced by the operator running
 * `scripts/set-password.ts` rather than by re-creating the user.
 */
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    /** Encrypted: a display name is personal data with no lookup on it. */
    name: encryptedText('name'),
    /** argon2id hash. Never the password, and never logged. */
    passwordHash: text('password_hash').notNull(),
    /** `admin` may open `/admin`. An invited user starts as `member`. */
    role: text('role').notNull().default('member').$type<UserRole>(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [uniqueIndex('users_email_idx').on(table.email)],
)

/**
 * A signed-in device.
 *
 * The cookie carries `<session id>.<random token>`; only the SHA-256 of the
 * token is stored. That is what makes sign-out meaningful: deleting the row
 * revokes that device immediately, which a self-contained signed cookie cannot
 * do. Several rows per user is the normal case — a laptop and a phone.
 */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 hex of the random token; the token itself is never stored. */
    tokenHash: text('token_hash').notNull(),
    /** Free-text hint, when a client sends one. Never used for authorisation. */
    userAgent: text('user_agent'),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('sessions_user_idx').on(table.userId),
    index('sessions_expires_idx').on(table.expiresAt),
  ],
)

/**
 * A credential an AI agent uses instead of a browser session.
 *
 * Separate from `sessions` on purpose: an agent token does not expire on the
 * browser's 30-day clock, is not listed as a signed-in device, and revoking it
 * does not sign anyone out. The raw value is shown once when it is created;
 * only its SHA-256 is stored, so a database copy cannot be replayed.
 */
export const mcpTokens = sqliteTable(
  'mcp_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** A label the user picks, to tell two agents apart in settings. */
    name: text('name').notNull(),
    /** SHA-256 hex of the random secret; the secret itself is never stored. */
    tokenHash: text('token_hash').notNull(),
    /** Last successful use, so an unused token can be spotted and removed. */
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [index('mcp_tokens_user_idx').on(table.userId)],
)

/** A single connected mailbox. More than one is supported; they are merged. */
export const accounts = sqliteTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    /**
     * The person who connected this mailbox.
     *
     * Null only for rows written before user accounts existed, or by tests that
     * do not need one. Production always resolves accounts through a session, so
     * a null owner is unreachable rather than shared.
     *
     * The cascade below is real, but not because this declaration says so. The
     * column was added to the existing table by `ALTER TABLE` in migration 0013,
     * and SQLite cannot attach a cascading foreign key that way: databases made
     * by the migrations carry it as `NO ACTION`. `src/db/rebuild-user-cascades.ts`
     * rebuilds the table on startup when it finds that state, so a user delete
     * reaches the mailbox and, through it, the stored mail. `app_settings.user_id`
     * came in the same way and is rebuilt by the same module. Keep the
     * declarations and the rebuild in step.
     */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Which provider the stored token and thread ids belong to.
     *
     * `google` is the default so every existing row keeps working after the
     * migration — the column was added in the same release as the seam, and an
     * un-marked account can only have been a Gmail one.
     */
    provider: text('provider').$type<Provider>().notNull().default('google'),
    /** AES-256-GCM ciphertext of the OAuth refresh token. Never store plaintext. */
    refreshTokenEncrypted: text('refresh_token_encrypted').notNull(),
    accessTokenExpiresAt: integer('access_token_expires_at', {
      mode: 'timestamp_ms',
    }),
    scopes: text('scopes'),
    /**
     * Account-wide reply-style defaults; sender profiles may override them.
     * Encrypted: both are the user's own words, read only to prefill a draft.
     */
    defaultReplyGreeting: encryptedText('default_reply_greeting'),
    defaultReplySignature: encryptedText('default_reply_signature'),
    defaultStripQuotedHistory: integer('default_strip_quoted_history', {
      mode: 'boolean',
    })
      .notNull()
      .default(true),
    defaultStripGreeting: integer('default_strip_greeting', {
      mode: 'boolean',
    })
      .notNull()
      .default(true),
    defaultStripSignature: integer('default_strip_signature', {
      mode: 'boolean',
    })
      .notNull()
      .default(true),

    /**
     * When the provider's push notification registration expires.
     *
     * Gmail's `users.watch` expires after at most seven days and must be renewed;
     * null means "never registered". Only Gmail fills this in today — Graph
     * subscriptions need their own renewal and are not implemented.
     */
    pushExpiresAt: integer('push_expires_at', { mode: 'timestamp_ms' }),

    /**
     * Which revision of the derived fields this account's conversations reflect.
     *
     * Incremental sync only revisits threads Gmail reports as changed, so a
     * newly added derived column (`is_automated`, later `topic`) would otherwise
     * keep its migration default forever — silently, with no error. Bump
     * `DERIVED_VERSION` in repository.ts and existing rows are recomputed from
     * the stored messages on the next load.
     */
    derivedVersion: integer('derived_version').notNull().default(0),

    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('accounts_email_idx').on(table.email),
    index('accounts_user_idx').on(table.userId),
  ],
)

/**
 * A Gmail thread, treated as a conversation with state.
 *
 * `topic` and `goal` are user-owned. The goal is the source of truth for intent;
 * `state` may be overwritten by the decision layer but is always user-overridable.
 */
export const conversations = sqliteTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    providerThreadId: text('provider_thread_id').notNull(),
    /** Encrypted at rest; the subject line is mail content. */
    subject: encryptedText('subject').notNull(),
    /**
     * Normalized participants, JSON array of {name, email}.
     *
     * Deliberately not encrypted. `listContactThreads` finds an address with SQL
     * `json_each` over this column, which cannot parse an envelope; matching in
     * JavaScript instead would mean loading every thread of every mailbox. The
     * only thing it holds is addresses, which already sit in the clear on each
     * message (`from`/`to`/`cc`), so an envelope here would not hide anything
     * the message rows do not.
     */
    participants: text('participants', { mode: 'json' })
      .$type<Participant[]>()
      .notNull()
      .default(sql`'[]'`),

    state: text('state')
      .$type<ConversationState>()
      .notNull()
      .default('informational'),
    /** True when the last message in the thread was sent by the account owner. */
    awaitingReply: integer('awaiting_reply', { mode: 'boolean' })
      .notNull()
      .default(false),

    /**
     * Short human-readable description of what the conversation is about now.
     * Written by a model from the mail, so it is content and is encrypted.
     */
    topic: encryptedText('topic'),
    /** User-defined description of what they want to accomplish. User-owned. */
    goal: encryptedText('goal'),

    importance: integer('importance').notNull().default(5),
    urgency: integer('urgency').notNull().default(5),
    requiresReply: integer('requires_reply', { mode: 'boolean' })
      .notNull()
      .default(false),
    intent: text('intent').$type<Intent>().notNull().default('unknown'),

    messageCount: integer('message_count').notNull().default(0),
    attachmentCount: integer('attachment_count').notNull().default(0),
    isStarred: integer('is_starred', { mode: 'boolean' })
      .notNull()
      .default(false),
    isMuted: integer('is_muted', { mode: 'boolean' }).notNull().default(false),
    isArchived: integer('is_archived', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * No human on the other side — every message came from the owner or a no-reply
     * sender. Derived on every sync from the messages, never edited by hand, so a
     * thread that gains a human reply reverts to chat view by itself.
     */
    isAutomated: integer('is_automated', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * Which folder the thread is filed in: inbox, archive, trash or spam.
     *
     * Rewritten from the provider's labels on every sync, so trashing or
     * reporting mail in Gmail itself reaches here too. A matching spam rule or
     * a sender the user has marked is the one *local* input: it can file inbox
     * mail as spam before the provider has an opinion.
     */
    folder: text('folder').$type<MailFolder>().notNull().default('inbox'),

    /**
     * The user's own filing: the custom label they moved this thread into, or
     * null when the rules still decide.
     *
     * Stored as the rule's id rather than its name, so renaming a label moves
     * every thread with it. A label that has since been deleted or disabled
     * stops matching here and the thread falls back to the rules — losing a label
     * must not strand the conversation outside every section.
     */
    organizationGroupId: text('organization_group_id'),

    /**
     * The user's own call on the state, or null when they have made none.
     *
     * The one derived-looking column a decision layer is not allowed to write.
     * The user saying "this is not important" has to outlive every re-decide and
     * every later sync — incremental sync only revisits threads Gmail reports as
     * changed, so a call that is not stored is a call that gets computed away.
     */
    stateOverride: text('state_override').$type<ConversationState>(),
    /**
     * The thread's last activity when the call was made.
     *
     * The call was a judgement about the messages that existed then, so a newer
     * message voids it — the thread comes back for a fresh look rather than
     * staying filed away forever.
     */
    stateOverrideMessageAt: integer('state_override_message_at', {
      mode: 'timestamp_ms',
    }),

    /**
     * The user's own score for this thread, 1–10, or null when the decision
     * layer's number stands.
     *
     * Stored beside `importance` rather than overwriting it: the score is a
     * decision the model re-derives on every re-decide, and the user's answer has
     * to survive that. Effective importance is this when it is current, and the
     * decision otherwise.
     */
    importanceOverride: integer('importance_override'),
    /**
     * The thread's last activity when the score was set.
     *
     * The same rule as `stateOverrideMessageAt`: the score was a judgement about
     * the mail that existed then, so a newer message voids it and the thread is
     * scored again rather than staying at an answer nobody re-read.
     */
    importanceOverrideMessageAt: integer('importance_override_message_at', {
      mode: 'timestamp_ms',
    }),

    /**
     * The sent time of the newest message the user has seen in this thread.
     *
     * The per-message "viewed" state, stored as one high-water mark rather than a
     * flag per message: `saveConversation` replaces a thread's messages wholesale
     * on every sync, so a column on `messages` would be wiped by the next sync of
     * that thread and the user's reading would silently come undone. Any message
     * older than this mark is one they have seen; anything newer is unread.
     *
     * Viewing is deliberately *not* the same as done: this is set by opening a
     * thread, and it never moves the thread's state or its Done mark, so reading
     * mail can never be mistaken for having dealt with it.
     */
    seenAt: integer('seen_at', { mode: 'timestamp_ms' }),

    /**
     * The mailbox's own read flag for this thread: true while it still holds
     * mail the provider counts as unread (Gmail's `UNREAD` label).
     *
     * Provider truth rather than user state, so it is rewritten by every sync —
     * reading the mail in Gmail itself has to clear the dot here too. Null means
     * the row was written before this column existed; the inbox falls back to
     * `seen_at` there, so upgrading does not mark a whole mailbox read.
     */
    unread: integer('unread', { mode: 'boolean' }),

    /**
     * The user's own "done" mark: when they said this thread was handled, and the
     * thread's last activity at that moment.
     *
     * Only the user sets it — not a sync, not the decision layer, and not opening
     * the thread (that is `seen_at`). That is the point: a thread stays visibly
     * open until something was actually done about it, which is what stops a
     * read-but-unanswered thread from disappearing into the rest.
     */
    doneAt: integer('done_at', { mode: 'timestamp_ms' }),
    /**
     * The thread's `lastMessageAt` when the mark was made.
     *
     * The mark was a judgement about the mail that existed then, so newer mail
     * voids it — the same rule as `stateOverrideMessageAt`, and for the same
     * reason: a Done thread that receives a reply has to come back rather than
     * stay filed away forever.
     */
    doneMessageAt: integer('done_message_at', { mode: 'timestamp_ms' }),

    /**
     * Whether this conversation can be replied to at all.
     *
     * Two steps. The deterministic machine-mail marker settles it first — an
     * address that marks itself no-reply is not replyable. The decision model
     * (Jev) then decides the rest, for "letters" a human sent that still have
     * nobody to answer. False hides the composer and shows the "No reply" tag.
     */
    replyable: integer('replyable', { mode: 'boolean' })
      .notNull()
      .default(true),

    lastMessageAt: integer('last_message_at', {
      mode: 'timestamp_ms',
    }).notNull(),
    /** Bumped whenever the decision layer writes, so the UI can invalidate. */
    decidedAt: integer('decided_at', { mode: 'timestamp_ms' }),

    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('conversations_account_thread_idx').on(
      table.accountId,
      table.providerThreadId,
    ),
    index('conversations_state_idx').on(table.accountId, table.state),
    index('conversations_folder_idx').on(table.accountId, table.folder),
    index('conversations_last_message_idx').on(table.lastMessageAt),
  ],
)

/**
 * One message inside a conversation. `bodyText` holds the *stripped* body
 * (greetings, signatures, and quoted history removed) — the chat-view content.
 * The raw MIME stays in Gmail; we only cache what we render.
 */
export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    providerMessageId: text('provider_message_id').notNull(),
    internetMessageId: text('internet_message_id'),
    /**
     * The RFC `In-Reply-To` and `References` ids, brackets stripped.
     *
     * They are what link a reply to the message it answers when the provider did
     * not put both in the same thread. The inbox merge unions on these ids too,
     * otherwise a reply Gmail/Graph split into its own thread looked like a new
     * conversation even though it pointed straight at the sent message.
     */
    inReplyTo: text('in_reply_to'),
    referenceIds: text('reference_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    from: text('from', { mode: 'json' }).$type<Participant>().notNull(),
    to: text('to', { mode: 'json' }).$type<Participant[]>().notNull(),
    cc: text('cc', { mode: 'json' })
      .$type<Participant[]>()
      .notNull()
      .default(sql`'[]'`),

    /**
     * The message's content columns are encrypted at rest with the same
     * AES-256-GCM envelope as the OAuth tokens — see `./encrypted-column.ts`.
     * The SQL type stays `text`, so these are readable to the app and not to
     * whoever copies the database file.
     */
    subject: encryptedText('subject').notNull(),
    snippet: encryptedText('snippet'),
    /** Original provider body parts, retained locally for lossless re-parsing. */
    rawBodyText: encryptedText('raw_body_text'),
    rawBodyHtml: encryptedText('raw_body_html'),
    bodyText: encryptedText('body_text'),
    bodyHtml: encryptedText('body_html'),
    /** Plaintext signature block detected on this message, re-added on reply. */
    signatureText: encryptedText('signature_text'),
    /**
     * Greeting detected on this message, e.g. "Hi Sarah,".
     *
     * Stored for the same reason as the signature: it is hidden on display but
     * restored when replying, so a reply does not silently lose it.
     */
    greetingText: encryptedText('greeting_text'),
    detectedGreetingText: encryptedText('detected_greeting_text'),
    detectedSignatureText: encryptedText('detected_signature_text'),
    strippedQuote: encryptedText('stripped_quote'),

    sentAt: integer('sent_at', { mode: 'timestamp_ms' }).notNull(),
    isFromAccountOwner: integer('is_from_account_owner', { mode: 'boolean' })
      .notNull()
      .default(false),
    isDraft: integer('is_draft', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('messages_conversation_provider_idx').on(
      table.conversationId,
      table.providerMessageId,
    ),
    index('messages_conversation_sent_idx').on(
      table.conversationId,
      table.sentAt,
    ),
  ],
)

/** Attachments stay in Gmail; we cache metadata and a local path only if fetched. */
export const attachments = sqliteTable(
  'attachments',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    providerAttachmentId: text('provider_attachment_id').notNull(),
    /** Encrypted: a file name says what the mail was about. */
    filename: encryptedText('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    /** Byte size as reported by Gmail. */
    sizeBytes: integer('size_bytes').notNull().default(0),
    /** Inline images render as previews; attachments render as a chip. */
    isInline: integer('is_inline', { mode: 'boolean' })
      .notNull()
      .default(false),
    /** Optional local cache path; absent means "fetch on demand". */
    localPath: text('local_path'),
    contentId: text('content_id'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('attachments_message_provider_idx').on(
      table.messageId,
      table.providerAttachmentId,
    ),
    index('attachments_conversation_idx').on(table.conversationId),
  ],
)

/**
 * Audit trail of decision-layer output. Kept append-only so we can inspect why a
 * conversation was classified the way it was — and diff it when Jev replaces the
 * initial structured-output implementation.
 */
export const decisions = sqliteTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    /** Which implementation produced this: 'llm' today, 'jev' later. */
    provider: text('provider').notNull().default('llm'),
    model: text('model'),
    state: text('state').$type<ConversationState>().notNull(),
    importance: integer('importance').notNull(),
    urgency: integer('urgency').notNull(),
    requiresReply: integer('requires_reply', { mode: 'boolean' }).notNull(),
    intent: text('intent').$type<Intent>().notNull(),
    topic: encryptedText('topic'),
    /**
     * Reasoning trace, for debugging classification quality. Encrypted: a trace
     * can quote the mail it read, so it is content with a short useful life (see
     * `scripts/prune-data.ts`).
     */
    reasoning: encryptedText('reasoning'),
    decidedAt: integer('decided_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('decisions_conversation_idx').on(
      table.conversationId,
      table.decidedAt,
    ),
  ],
)

export type Participant = {
  name?: string | null
  email: string
}

/**
 * What the user has taught the app about one sender.
 *
 * Kept apart from `sender_profiles` on purpose: that table holds preferences
 * the user set (how to parse this sender's mail, how to sign a reply), while
 * this is an inference drawn from what they *did* — they filed a thread from
 * this sender away, or brought one back.
 *
 * Two timestamps rather than a counter, because the most recent thing the user
 * did is the signal that matters: ignoring again re-arms the learning, and a
 * restore switches it off until they file something away again. A counter would
 * make "bring one back" a no-op for a sender filed away more than once.
 */
export const senderSignals = sqliteTable(
  'sender_signals',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Looked up by address, so it uses the deterministic envelope. */
    senderEmail: encryptedMatchText('sender_email').notNull(),
    /** Last time the user filed a thread from this sender away. */
    ignoredAt: integer('ignored_at', { mode: 'timestamp_ms' }),
    /** Last time the user brought one back and told the app to stop assuming. */
    restoredAt: integer('restored_at', { mode: 'timestamp_ms' }),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('sender_signals_account_email_idx').on(
      table.accountId,
      table.senderEmail,
    ),
  ],
)

export { SPAM_RULE_FIELDS } from '#/lib/spam/fields.ts'
export type { SpamRuleField } from '#/lib/spam/fields.ts'

/**
 * A user-authored rule that files matching mail in Spam.
 *
 * Deliberately small and separate from `organization_rules`: a custom label is
 * where mail *belongs*, while this says it should not be read at all. The two
 * also act at different times — labels are applied by the decision layer, spam
 * rules by the sync before the thread is ever shown.
 *
 * Rules are alternatives, like a label's: any enabled rule that matches files
 * the thread. A rule is global to the user rather than per mailbox, because a
 * sender is the same sender whichever address they write to.
 */
export const spamRules = sqliteTable(
  'spam_rules',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    field: text('field').$type<SpamRuleField>().notNull(),
    /** Encrypted: an address, a domain or a subject fragment is mail content. */
    value: encryptedText('value').notNull(),
    position: integer('position').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('spam_rules_user_position_idx').on(table.userId, table.position),
  ],
)

/**
 * What the user has taught the app about one sender's mail.
 *
 * The self-updating half of spam handling: marking a thread as spam writes the
 * sender here, and every later thread from them is filed as spam without being
 * asked about again. `notSpamAt` is the correction — it is more recent than
 * `spamAt` exactly when the user brought a sender back, so a single swift
 * "not spam" undoes the learning instead of needing a second list to prune.
 *
 * Two timestamps rather than a counter, for the same reason `sender_signals`
 * uses them: a restore that happened last is what the user currently means.
 */
export const spamSenderSignals = sqliteTable(
  'spam_sender_signals',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Normalized address; looked up directly, so the deterministic envelope. */
    senderEmail: encryptedMatchText('sender_email').notNull(),
    /** Last time the user filed this sender's mail as spam. */
    spamAt: integer('spam_at', { mode: 'timestamp_ms' }),
    /** Last time the user said a thread from them was not spam. */
    notSpamAt: integer('not_spam_at', { mode: 'timestamp_ms' }),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('spam_sender_signals_account_email_idx').on(
      table.accountId,
      table.senderEmail,
    ),
  ],
)

/**
 * A named greeting and signature the user can assign to senders.
 *
 * The pair is the unit, exactly like `ReplyStyle`: a greeting is how the mail
 * opens and the signature is how it closes, and mixing halves of two styles is
 * not a combination the user asked for. A style belongs to the person, not to a
 * mailbox, because a client written to from two addresses should be addressed
 * the same way from both.
 */
export const replyStyles = sqliteTable(
  'reply_styles',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Encrypted: the user's own name for the style, not a system label. */
    name: encryptedText('name').notNull(),
    /** Encrypted: the user's own words, read only to prefill a message. */
    greeting: encryptedText('greeting'),
    signature: encryptedText('signature'),
    /**
     * The style used when a sender has no explicit assignment.
     *
     * At most one per user; the store enforces that when setting it, since
     * SQLite has no partial unique index over an encrypted name.
     */
    isDefault: integer('is_default', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [index('reply_styles_user_idx').on(table.userId)],
)

/**
 * An unsent new thread: the "concept" of a message.
 *
 * When the composer for a new thread holds a body and the user has not sent it
 * (the window was closed, the page was left), the draft is kept here rather
 * than lost, and reopening compose restores it. One per mailbox: there is a
 * single in-progress new thread at a time, so the unique index on
 * `(user, account)` is what makes the save an upsert instead of a growing pile.
 *
 * The recipient lists and attachments are JSON in encrypted columns, the same
 * shape the send path takes, so a concept resumes into the composer unchanged.
 */
export const concepts = sqliteTable(
  'concepts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Encrypted JSON arrays of addresses, as the composer typed them. */
    to: encryptedText('to_json').notNull(),
    cc: encryptedText('cc_json').notNull(),
    bcc: encryptedText('bcc_json').notNull(),
    subject: encryptedText('subject').notNull(),
    body: encryptedText('body').notNull(),
    /** Encrypted JSON of `{ filename, contentType, data }` uploads. */
    attachments: encryptedText('attachments_json').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('concepts_user_account_idx').on(table.userId, table.accountId),
  ],
)

export const SCHEDULED_SEND_STATUSES = [
  'pending',
  'sent',
  'cancelled',
  'failed',
] as const

export type ScheduledSendStatus = (typeof SCHEDULED_SEND_STATUSES)[number]

/**
 * A message scheduled to send later.
 *
 * The composer's "Send later" writes one of these instead of handing the
 * message to the provider; a due row is dispatched by `dispatchDueScheduledSends`
 * (run when the mailbox loads and when the composer opens) through the ordinary
 * send path, so a scheduled message gets the same greeting, signature,
 * validation and attachment handling as one sent immediately.
 *
 * `status` starts `pending`; dispatch moves it to `sent` (with the provider's
 * thread id) or `failed` (with the provider's sentence in `error`). A row the
 * user cancels while still pending becomes `cancelled` and is never dispatched.
 */
export const scheduledSends = sqliteTable(
  'scheduled_sends',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Encrypted JSON arrays of addresses, as the composer typed them. */
    to: encryptedText('to_json').notNull(),
    cc: encryptedText('cc_json').notNull(),
    bcc: encryptedText('bcc_json').notNull(),
    subject: encryptedText('subject').notNull(),
    body: encryptedText('body').notNull(),
    /** Encrypted JSON of `{ filename, contentType, data }` uploads. */
    attachments: encryptedText('attachments_json').notNull(),
    /** When the message must leave. */
    sendAt: integer('send_at', { mode: 'timestamp_ms' }).notNull(),
    status: text('status')
      .$type<ScheduledSendStatus>()
      .notNull()
      .default('pending'),
    /** The provider thread the dispatched send created, when it reports one. */
    threadId: text('thread_id'),
    /** The provider's refusal when dispatch failed; shown verbatim. */
    error: text('error'),
    sentAt: integer('sent_at', { mode: 'timestamp_ms' }),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('scheduled_sends_user_status_send_idx').on(
      table.userId,
      table.status,
      table.sendAt,
    ),
  ],
)

/** Per-sender parsing and reply-style preferences owned by an account. */
export const senderProfiles = sqliteTable(
  'sender_profiles',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Looked up by address, so it uses the deterministic envelope. */
    senderEmail: encryptedMatchText('sender_email').notNull(),
    stripQuotedHistory: integer('strip_quoted_history', { mode: 'boolean' })
      .notNull()
      .default(true),
    stripGreeting: integer('strip_greeting', { mode: 'boolean' })
      .notNull()
      .default(true),
    stripSignature: integer('strip_signature', { mode: 'boolean' })
      .notNull()
      .default(true),
    useAccountParsingDefaults: integer('use_account_parsing_defaults', {
      mode: 'boolean',
    })
      .notNull()
      .default(false),
    /** When false, reply style inherits account defaults / the user's own mail. */
    replyStyleEnabled: integer('reply_style_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * A named style assigned to this sender, or null for the custom pair below.
     *
     * Wins over `replyStyleEnabled` and the custom pair: assigning a style is the
     * more specific instruction. Deleting the style clears this and the sender
     * falls back to the account default, which is what `onDelete: 'set null'`
     * expresses in the database.
     */
    replyStyleId: text('reply_style_id').references(() => replyStyles.id, {
      onDelete: 'set null',
    }),
    /** Encrypted: the user's own greeting and sign-off, quoted from their mail. */
    replyGreeting: encryptedText('reply_greeting'),
    replySignature: encryptedText('reply_signature'),

    /**
     * Whether a reply can reach this sender at all — the user's own answer.
     *
     * The machine-mail marker and Jev both miss the case this exists for: a
     * company writing from an ordinary address (`updates@`, `account@`) whose
     * mail is view-only, so there is nothing to answer. The user is the only one
     * who can know that, so the flag lives here among the other per-sender
     * preferences they set — and, like `topic` and `goal`, it outranks both: a
     * marked sender's threads are never handed to Jev's replyability question.
     *
     * True by default, so a row saved for parsing or reply style alone changes
     * nothing about replyability. False hides the composer and shows the "No
     * reply" tag on every thread from the address; it deliberately leaves `state`
     * alone — the user is saying they cannot answer, not that it does not matter.
     */
    replyable: integer('replyable', { mode: 'boolean' })
      .notNull()
      .default(true),

    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('sender_profiles_account_email_idx').on(
      table.accountId,
      table.senderEmail,
    ),
  ],
)

/**
 * Display names learned from stored mail, per mailbox.
 *
 * The mailbox headers are the only address book this app has: a name is worth
 * keeping once a message has carried it, so a later thread from the same address
 * stays a person rather than an address. Keyed by `(account, address)` because
 * the same person can write to two of the user's mailboxes with two spellings.
 *
 * Names are the *latest* non-empty one seen; a message with only an address
 * never erases a name already learned.
 */
/** The fields kept about a correspondent; `summary` is the one users read. */
export const CONTACT_CONTEXT_FIELDS = [
  'roleCompany',
  'relationship',
  'topics',
  'currentWork',
  'summary',
] as const

export type ContactContextField = (typeof CONTACT_CONTEXT_FIELDS)[number]

/**
 * Which fields the app wrote and which the user did.
 *
 * The pair is what stops an automatic refresh from quietly replacing a note the
 * user typed: absent means nobody has claimed the field yet.
 */
export type ContactContextSources = Partial<
  Record<ContactContextField, 'auto' | 'user'>
>

export const contactContexts = sqliteTable(
  'contact_contexts',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Normalized email address; shared across this user's connected mailboxes.
     * Half of the key, so it uses the deterministic envelope.
     */
    email: encryptedMatchText('email').notNull(),
    /** The working notes and the summary below are encrypted: all content. */
    roleCompany: encryptedText('role_company'),
    relationship: encryptedText('relationship'),
    topics: encryptedText('topics'),
    currentWork: encryptedText('current_work'),
    /**
     * One or two plain-language sentences describing the relationship.
     *
     * This is the part the user sees by default: the four fields above are
     * working notes for classification, while the summary is the short version
     * of what the app understands about the person.
     */
    summary: encryptedText('summary'),
    /**
     * Provenance per field. `auto` is provisional and may be revised by a later
     * mail; `user` is the user's own words and is never overwritten by a
     * refresh. A cleared field drops its entry so a later mail may fill it again.
     */
    sources: text('sources', { mode: 'json' }).$type<ContactContextSources>(),
    /** User's 1–10 importance rating for this correspondent; null means unrated. */
    importance: integer('importance'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.email] }),
    index('contact_contexts_email_idx').on(table.email),
  ],
)

/**
 * A tag the user put on a correspondent.
 *
 * Free-form on purpose: a tag is a word the user typed, and "which tags exist"
 * is whatever their contacts carry, so these rows are the authority on who has
 * what. A rename is therefore not a special operation — it is adding the new
 * spelling and removing the old one, which is also what makes a tag shared by
 * two people behave the same as one used once. `contactTagDescriptions` is the
 * other half: the words that exist on their own, plus what each one means.
 *
 * Keyed by `(user, address)`, like the profile: a person corresponds through
 * whichever mailbox reaches them, and their tags follow the person rather than
 * the account. The tag text is stored as typed (trimmed); the writer refuses a
 * case-only duplicate so "Acme" and "acme" cannot both sit on one contact.
 */
/** Who wrote a tag. `auto` may be revised by a later refresh; `user` never is. */
export const CONTACT_TAG_SOURCES = ['auto', 'user'] as const
export type ContactTagSource = (typeof CONTACT_TAG_SOURCES)[number]

export const contactTags = sqliteTable(
  'contact_tags',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Normalized address; shared across this user's connected mailboxes.
     * Part of the key, so it uses the deterministic envelope.
     */
    email: encryptedMatchText('email').notNull(),
    /**
     * The tag as the user typed it, trimmed.
     *
     * Left as text while the address beside it is encrypted, because the tag is
     * the half of the key that is *searched by case-folded text*:
     * `lower(tag) = lower(?)` in `#/lib/contacts/tags.ts` and
     * `#/lib/contacts/tag-refresh.ts`. SQLite's `lower()` cannot operate on a
     * ciphertext, and a tag is a word the user chose ("client", "acme") rather
     * than mail content.
     */
    tag: text('tag').notNull(),
    /**
     * Who wrote this tag, and therefore who may change it.
     *
     * The same provenance rule the profile fields follow, in one column rather
     * than a per-field map: the user's tags are theirs, and an automatic refresh
     * only adds or removes the ones it wrote. A tag the user adds on top of an
     * automatic one claims it, so the next refresh cannot take it away.
     */
    source: text('source').$type<ContactTagSource>().notNull().default('user'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.email, table.tag] }),
    // The directory filters by one tag across every contact, so the lookup runs
    // from the tag side even though the row is keyed from the person's.
    index('contact_tags_user_tag_idx').on(table.userId, table.tag),
  ],
)

/**
 * What a tag means, in the user's words.
 *
 * Kept out of `contact_tags` because the description is about the word rather
 * than about one person carrying it: stored on the rows it would be written once
 * per contact, and the meaning would disappear with the last contact that had
 * it. The key is the lowercased tag text — the same grouping the management
 * list uses — so "Acme" and "acme" cannot drift into two descriptions.
 *
 * There is deliberately no row for a tag nobody carries: descriptions are
 * written from the list of tags in use, and deleting a tag deletes its
 * description with it.
 */
export const contactTagDescriptions = sqliteTable(
  'contact_tag_descriptions',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Lowercased tag text, so the key matches however the tag was typed. */
    tag: text('tag').notNull(),
    /** What the tag is for, one line, as the user or the app wrote it. */
    description: encryptedText('description').notNull(),
    /**
     * Who wrote the sentence, and therefore who may rewrite it.
     *
     * `auto` is the app's own draft: it is refreshed when the people carrying
     * the tag change, because the sentence is meant to describe that membership.
     * `user` is never rewritten — the first save by hand claims the text, the
     * same provenance rule the tags themselves follow.
     */
    source: text('source').$type<ContactTagSource>().notNull().default('user'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [primaryKey({ columns: [table.userId, table.tag] })],
)

/** Who wrote an organisation's description. `mail` is a quote, not a guess. */
export const ORGANIZATION_FOCUS_SOURCES = ['user', 'mail'] as const
export type OrganizationFocusSource =
  (typeof ORGANIZATION_FOCUS_SOURCES)[number]

/**
 * What a company does, keyed by the domain its people write from.
 *
 * The one thing a domain cannot say. Organisations are otherwise derived from
 * the address, so there is no row to keep true — this table exists only for the
 * description, and a missing row simply means nobody has written one.
 *
 * `focus` is the accepted wording, and `focusSource` records where it came
 * from: `user` is their own sentence, `mail` is a quote from a signature or
 * footer they chose to keep. `suggestedFocus` is a mail-stated line waiting on
 * that choice — the refresh writes it, but it never becomes the description
 * until the user accepts it. A user-written description is never replaced by a
 * suggestion.
 *
 * Shared by everyone at the domain because the company is: two contacts at
 * `acme.com` read the same description, and editing it from either one edits
 * it for both.
 */
export const contactOrganizations = sqliteTable(
  'contact_organizations',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Registrable domain, the same grouping key the directory derives. Part of
     * the key, so it uses the deterministic envelope.
     */
    domain: encryptedMatchText('domain').notNull(),
    /** What the company does, in the user's or the accepted mail's words. */
    focus: encryptedText('focus'),
    focusSource: text('focus_source').$type<OrganizationFocusSource>(),
    /** A mail-stated line the user has not accepted or dismissed yet. */
    suggestedFocus: encryptedText('suggested_focus'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [primaryKey({ columns: [table.userId, table.domain] })],
)

/** What happened to one address's membership of one tag. */
export const CONTACT_TAG_EVENT_ACTIONS = ['added', 'removed'] as const
export type ContactTagEventAction = (typeof CONTACT_TAG_EVENT_ACTIONS)[number]

/**
 * The change log of the tag vocabulary: who was added to a tag and who left it.
 *
 * Two uses, and neither can be reconstructed from the rows themselves:
 *
 * - **The history.** `contact_tags` says who carries a tag *now*; it cannot say
 *   that the tag was made for a project that ended, or that half its people were
 *   removed last week. The management screen shows the latest few changes for
 *   exactly that reason.
 * - **The trigger for an automatic description.** A description written by the
 *   app (`contact_tag_descriptions.source = 'auto'`) is refreshed when the newest
 *   event for its tag is newer than the text, so the sentence keeps describing
 *   the membership it was drawn from rather than the one it started with.
 *
 * `tag` is stored lowercased, like the description key, so a rename moves the
 * history with the word instead of leaving it under the old spelling.
 */
export const contactTagEvents = sqliteTable(
  'contact_tag_events',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Lowercased tag text. */
    tag: text('tag').notNull(),
    /** The contact whose membership changed. Read, never searched, so a random IV. */
    email: encryptedText('email').notNull(),
    action: text('action').$type<ContactTagEventAction>().notNull(),
    /** Whether the user made the change or an automatic refresh did. */
    source: text('source').$type<ContactTagSource>().notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    // Read newest-first for one tag, and scanned per user for the page.
    index('contact_tag_events_user_tag_created_idx').on(
      table.userId,
      table.tag,
      table.createdAt,
    ),
  ],
)

/**
 * A custom inbox section: the user's own name, meaning and order for a group of
 * threads.
 *
 * Separate from `organization_rules` because the two answer different questions.
 * This is *what the section is* — the name shown in the heading, the meaning
 * under it, whether it is shown at all, and where it sits. The rules are *how a
 * thread is found for it*, and there may be none: a label with no rules is one
 * only judgement can place, which is what the decision model reads its
 * description for.
 *
 * Keeping them apart is what lets one label match several ways — "invoices" can
 * be a domain *or* a subject line — where a single row could only ever test one
 * field once.
 */
export const organizationLabels = sqliteTable(
  'organization_labels',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** User-facing name of the custom inbox section. Encrypted: user's words. */
    name: encryptedText('name').notNull(),
    /**
     * What this label means, in the user's words — shown under the inbox heading
     * so a section explains itself rather than only naming itself, and read by
     * the decision model when the label has no rules.
     */
    description: encryptedText('description').notNull().default(''),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** Lower number wins; array order is preserved by the settings UI. */
    position: integer('position').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('organization_labels_user_position_idx').on(
      table.userId,
      table.position,
    ),
  ],
)

/**
 * One test a label runs against a thread.
 *
 * A label may have several, and they are alternatives rather than conditions: a
 * thread is filed as soon as any enabled label has any matching rule. Deleting a
 * rule is how it stops matching — there is no per-rule off switch, because a
 * rule you do not want is a rule you should remove, and `enabled` on the label
 * already answers "do I want this section at all".
 */
export const organizationRules = sqliteTable(
  'organization_rules',
  {
    id: text('id').primaryKey(),
    labelId: text('label_id')
      .notNull()
      .references(() => organizationLabels.id, { onDelete: 'cascade' }),
    field: text('field').$type<OrganizationRuleField>().notNull(),
    /** Encrypted: a rule value is a sender domain, a subject fragment or a topic. */
    value: encryptedText('value').notNull(),
    /** Lower number wins within the label; order decides which match names it. */
    position: integer('position').notNull(),
  },
  (table) => [
    index('organization_rules_label_position_idx').on(
      table.labelId,
      table.position,
    ),
  ],
)

/**
 * The user's own wording for the four built-in state labels.
 *
 * The state itself is not theirs to change — the decision layer and every stored
 * row speak in those four values, and a fifth would be a new classification rule
 * rather than a rename. What is theirs is the words: "Needs action" can be
 * "Do this now" and "Waiting for reply" can be "Ball with them". A row exists
 * only for a label the user changed from the default, so improved default copy
 * still reaches anyone who never edited theirs.
 */
export const stateLabels = sqliteTable(
  'state_labels',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    state: text('state').$type<ConversationState>().notNull(),
    /** The label's name, as the user wants it in headings and badges. */
    name: encryptedText('name').notNull(),
    /** What the label means and is for. */
    description: encryptedText('description').notNull().default(''),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [primaryKey({ columns: [table.userId, table.state] })],
)

export const CONTEXT_REVISION_SCOPES = ['contact', 'conversation'] as const
export type ContextRevisionScope = (typeof CONTEXT_REVISION_SCOPES)[number]

/**
 * Who made a change: the app refreshing context after a thread settled, or the
 * user editing it.
 *
 * The pair is what makes the log worth keeping. `auto` alone is a changelog;
 * `user` right after an `auto` is a correction, and a run of corrections in one
 * direction is the only honest evidence of what a label means to this person.
 */
export const CONTEXT_REVISION_SOURCES = ['auto', 'user'] as const
export type ContextRevisionSource = (typeof CONTEXT_REVISION_SOURCES)[number]

/**
 * Every change made to the context the app holds for one person.
 *
 * Two jobs, and both need the *previous* value rather than only the new one: an
 * Undo, and the correction signal that can teach the app what "Needs action"
 * means to this user. Neither can be reconstructed from the current row, so the
 * history has to be written when the write happens.
 *
 * Deliberately small and pruned per target: a safety net plus a correction log,
 * not an audit trail of everything the app has ever thought.
 */
export const contextRevisions = sqliteTable(
  'context_revisions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `contact` targets an address, `conversation` targets a conversation id. */
    scope: text('scope').$type<ContextRevisionScope>().notNull(),
    /**
     * Lowercased address for a contact, `conversations.id` for a conversation.
     * Indexed and searched, so it uses the deterministic envelope — which also
     * keeps the `contact_contexts.email = context_revisions.target` comparison
     * working, since both sides are then ciphertexts of the same address.
     */
    target: encryptedMatchText('target').notNull(),
    /** Which field changed: `state`, `topic`, `goal`, `roleCompany`, … */
    field: text('field').notNull(),
    /** The value before the write; null when there was none. Encrypted: content. */
    previousValue: encryptedText('previous_value'),
    /** The value written; null when the write cleared it. */
    nextValue: encryptedText('next_value'),
    source: text('source').$type<ContextRevisionSource>().notNull(),
    /** The thread the change was read from, when there is one. */
    threadId: text('thread_id'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    /** Set when the user undid this change; the revision itself is kept. */
    undoneAt: integer('undone_at', { mode: 'timestamp_ms' }),
  },
  (table) => [
    index('context_revisions_target_idx').on(
      table.userId,
      table.target,
      table.createdAt,
    ),
  ],
)

export const contacts = sqliteTable(
  'contacts',
  {
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /**
     * Lowercased address. Part of the key (and an upsert target), so it uses
     * the deterministic envelope.
     */
    email: encryptedMatchText('email').notNull(),
    name: encryptedText('name'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.email] }),
    index('contacts_email_idx').on(table.email),
  ],
)

/**
 * Where each mailbox's incremental sync left off, and when.
 *
 * One row per `(account, kind)` because a cursor means different things per
 * provider: Gmail's `historyId` is an opaque counter, Microsoft's is an ISO
 * timestamp, and a future IMAP adapter would store a UID pair. The kind keeps
 * them apart without a column per provider.
 *
 * The timestamp is separate from `accounts.updatedAt` on purpose: that column is
 * also bumped whenever the OAuth token is refreshed, so it cannot answer "when
 * did we last sync?". The staleness check needs exactly that question.
 */
export const syncCursors = sqliteTable(
  'sync_cursors',
  {
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** `history` for Gmail, `received` for Microsoft Graph. */
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.kind] }),
    index('sync_cursors_updated_idx').on(t.updatedAt),
  ],
)

/**
 * Install-wide settings. A single row, id `app`.
 *
 * The AI service credentials live here rather than in `.env`: they are secrets
 * the user sets in the UI, they are per-install, and they are encrypted at rest
 * with the same key as the OAuth refresh tokens. Keeping them out of the
 * environment also means the app can be configured without a redeploy.
 */
export const appSettings = sqliteTable(
  'app_settings',
  {
    id: text('id').primaryKey(),
    /**
     * The person these keys belong to.
     *
     * Per user, not per install: two people on one deployment must not share a
     * paid API key or a reply threshold. Null on the row written before accounts
     * existed, until the bootstrap user adopts it.
     *
     * Added by `ALTER TABLE` in migration 0013 like `accounts.user_id`, but
     * migration 0031 later rebuilt this table for other columns and baked the
     * cascade in. `src/db/rebuild-user-cascades.ts` checks it on startup anyway,
     * so the key is verified rather than taken on trust.
     */
    userId: text('user_id').references(() => users.id, {
      onDelete: 'cascade',
    }),
    /** AES-256-GCM ciphertext of the Jev API key. Never store plaintext. */
    jevApiKeyEncrypted: text('jev_api_key_encrypted'),
    jevModel: text('jev_model'),
    /** One of `anthropic` | `openai` | `gemini`, or null when topics are off. */
    llmProvider: text('llm_provider'),
    llmModel: text('llm_model'),
    /** AES-256-GCM ciphertext of the chosen LLM provider's API key. */
    llmApiKeyEncrypted: text('llm_api_key_encrypted'),
    /**
     * How important a conversation has to be before a draft is offered (1–10).
     *
     * The spec's "importance exceeds a configured threshold", and the reason it is
     * stored rather than hard-coded: a draft costs a paid API call per thread, and
     * what is worth one is the user's call. Compared against the same 1–10 the
     * decision layer scores, so the number on this row and the number on the
     * conversation are the same unit. Default mirrors
     * `REPLY_DRAFT_MIN_IMPORTANCE_DEFAULT` (written out rather than imported, so
     * the schema keeps no dependency on the conversation layer).
     */
    suggestReplyMinImportance: integer('suggest_reply_min_importance')
      .notNull()
      .default(6),
    /**
     * Whether every replyable thread may get a draft, regardless of importance.
     *
     * Off by default, which keeps the threshold authoritative. On is for a user
     * who wants the composer offered everywhere and is willing to pay for the
     * extra calls: importance then stops gating drafts, though the other
     * conditions — a model, a reachable recipient, and not having spoken last —
     * still apply.
     */
    suggestReplyAlways: integer('suggest_reply_always', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * Whether a reply the user sends is checked against the thread's goal.
     *
     * On by default: the goal is the reason a reply exists, and the check is what
     * says whether it did what it was for. It is a setting because it is one
     * extra model call per send, which is a cost the user should be able to
     * decline without losing drafts or topics.
     */
    goalCheckEnabled: integer('goal_check_enabled', { mode: 'boolean' })
      .notNull()
      .default(true),
    /**
     * Whether the app refreshes a thread's goal and the correspondent's profile
     * from the mail itself.
     *
     * On by default, because a profile that only changes when the user remembers
     * to fill it in is not context. It is still a switch: the wider prompt costs
     * more per decided thread, and it writes fields the user owns. Everything it
     * writes lands in `context_revisions` with an Undo, and a field the user
     * edited is never revised automatically.
     */
    autoContextEnabled: integer('auto_context_enabled', { mode: 'boolean' })
      .notNull()
      .default(true),
    /**
     * Whether avatars may be fetched from Gravatar.
     *
     * Off by default: the request carries an MD5 of the address to gravatar.com,
     * and a local-first mail client should not contact a third party about who
     * writes to you without being asked. Initials are the fallback either way.
     */
    useGravatar: integer('use_gravatar', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * The user's chosen inbox section order: a flat list of tokens, either
     * `state:<state>` or `label:<rule id>`. Null until they arrange it.
     *
     * Stored here rather than as a position on the rules because the order spans
     * both the four AI groups and the custom labels — a label sitting between two
     * states cannot be expressed as a rule's position among rules. Done is never
     * in the list: a finished thread is always last.
     */
    inboxOrder: text('inbox_order', { mode: 'json' }).$type<string[]>(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [uniqueIndex('app_settings_user_idx').on(table.userId)],
)

/**
 * One invite code, issued by an operator.
 *
 * The code itself is never stored — only its SHA-256 — for the same reason a
 * session token is not: a database dump would otherwise be a list of working
 * credentials. `useCount` is a counter rather than a `COUNT(*)` because
 * redemption compares it inside the same `UPDATE` that increments it, which is
 * what makes "single use" true under two simultaneous clicks.
 *
 * `email` is optional. Set, it binds redemption to that address and also makes
 * the invite reusable *by* that address, so a cleared cookie is not a lockout.
 * `notifiedAt` / `notifyError` describe the approval email, not the invite: a
 * failed send must not undo an approval.
 */
export const invites = sqliteTable(
  'invites',
  {
    id: text('id').primaryKey(),
    /** SHA-256 hex of the code. This is what redemption looks codes up by. */
    codeHash: text('code_hash').notNull(),
    /**
     * AES-256-GCM ciphertext of the code, so the operator can copy the link
     * again later.
     *
     * The hash alone cannot produce a link, and "mint a new one" is a poor
     * answer to "what did I send them?". Encrypted rather than plaintext for
     * the same reason refresh tokens are: a database dump should not be a list
     * of working invitations. Null when no `TOKEN_ENCRYPTION_KEY` is set — the
     * invite still works, the link just cannot be shown again.
     */
    codeEncrypted: text('code_encrypted'),
    /** Who it is for, in the operator's words. */
    label: text('label'),
    /** Lowercased. When set, only this address may redeem it. */
    email: text('email'),
    /** Redemptions by a *different* address each consume one. */
    maxUses: integer('max_uses').notNull().default(1),
    useCount: integer('use_count').notNull().default(0),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    /** When a mailbox accepted the approval email. Null means nothing was sent. */
    notifiedAt: integer('notified_at', { mode: 'timestamp_ms' }),
    /** The last send failure; cleared by a successful resend. */
    notifyError: text('notify_error'),
    createdBy: text('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('invites_code_hash_idx').on(table.codeHash),
    index('invites_email_idx').on(table.email),
  ],
)

export const ACCESS_REQUEST_STATUSES = [
  'pending',
  'approved',
  'declined',
  'redeemed',
] as const

export type AccessRequestStatus = (typeof ACCESS_REQUEST_STATUSES)[number]

/**
 * Someone who asked to get in.
 *
 * A row rather than an email, because the answer to "how many people wanted
 * this" has to be countable and because `note` — what they are trying to fix —
 * is the most useful thing a beta collects before anyone has seen the product.
 *
 * The partial unique index is the dedupe rule: one *pending* request per
 * address, while declined and approved rows may repeat over time.
 */
export const accessRequests = sqliteTable(
  'access_requests',
  {
    id: text('id').primaryKey(),
    /** Lowercased; the address the invite will be bound to. */
    email: text('email').notNull(),
    name: text('name'),
    /** "What are you trying to fix?" — required, because it is the signal. */
    note: text('note').notNull(),
    /** How they heard about it, when they say. */
    source: text('source'),
    status: text('status')
      .notNull()
      .default('pending')
      .$type<AccessRequestStatus>(),
    /** Set when the invite is redeemed, by the redemption itself. */
    inviteId: text('invite_id').references(() => invites.id, {
      onDelete: 'set null',
    }),
    decidedBy: text('decided_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    declinedReason: text('declined_reason'),
    decidedAt: integer('decided_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('access_requests_pending_email_idx')
      .on(table.email)
      .where(sql`status = 'pending'`),
    index('access_requests_status_idx').on(table.status, table.createdAt),
  ],
)

/**
 * Who used which invite.
 *
 * The code hash cannot answer "which invite produced this person", and the
 * funnel's redemption step needs exactly that. Cascades with the invite and the
 * user, so deleting either leaves no orphan.
 */
export const inviteRedemptions = sqliteTable(
  'invite_redemptions',
  {
    id: text('id').primaryKey(),
    inviteId: text('invite_id')
      .notNull()
      .references(() => invites.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Browser hint only; never used for authorisation. */
    userAgent: text('user_agent'),
    redeemedAt: integer('redeemed_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('invite_redemptions_invite_idx').on(table.inviteId),
    /** One redemption row per person per invite: re-entering is not a new use. */
    uniqueIndex('invite_redemptions_pair_idx').on(table.inviteId, table.userId),
  ],
)

export { FEEDBACK_STATUSES } from '#/lib/feedback/status.ts'
export type { FeedbackStatus } from '#/lib/feedback/status.ts'

/**
 * What a beta user said got in the way.
 *
 * `context` is the route plus a conversation id when there is one, so a
 * complaint about the composer arrives attached to the thread it happened on.
 * The email is optional and user-supplied: filling it in is permission to reply.
 */
export const feedback = sqliteTable(
  'feedback',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    email: encryptedText('email'),
    /** 1–5, or null when they only wrote something. */
    rating: integer('rating'),
    message: encryptedText('message').notNull(),
    /** Route, plus a conversation id when the form was opened from one. */
    context: text('context'),
    status: text('status').notNull().default('new').$type<FeedbackStatus>(),
    resolutionNote: encryptedText('resolution_note'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [index('feedback_status_idx').on(table.status, table.createdAt)],
)

/**
 * The closed list of things that leave no trace in the app's own tables.
 *
 * Everything else in the funnel is derived from rows written for the product's
 * own reasons. This is deliberately an enum in code: a general-purpose tracker
 * is a second copy of the truth, and it drifts.
 */
export const PRODUCT_EVENT_NAMES = [
  'active-day',
  'draft-generated',
  'draft-used',
  'feedback-opened',
  'invite-link-copied',
] as const

export type ProductEventName = (typeof PRODUCT_EVENT_NAMES)[number]

/**
 * One of those events.
 *
 * Never a subject, a sender, a body, a topic, or a third party's address: the
 * row is the user, the event name, a timestamp, and at most a conversation id.
 */
export const productEvents = sqliteTable(
  'product_events',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull().$type<ProductEventName>(),
    conversationId: text('conversation_id'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index('product_events_user_idx').on(table.userId, table.createdAt),
    index('product_events_name_idx').on(table.name, table.createdAt),
  ],
)

/**
 * Operator-authored questions.
 *
 * The beta needs to ask different things as it goes — "what got in the way?"
 * today, "would you use this?" next week — so the questions are rows, not code.
 * A form is frozen once it is published: editing it afterwards would make the
 * same prompt mean two things across two weeks, and the answers incomparable.
 */
export const FORM_STATUSES = ['draft', 'open', 'closed'] as const

export type FormStatus = (typeof FORM_STATUSES)[number]

export const FORM_AUDIENCES = ['all', 'selected'] as const

export type FormAudience = (typeof FORM_AUDIENCES)[number]

export { FORM_QUESTION_TYPES } from '#/lib/forms/types.ts'
export type { FormQuestionType } from '#/lib/forms/types.ts'

export const forms = sqliteTable(
  'forms',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('draft').$type<FormStatus>(),
    audience: text('audience').notNull().default('all').$type<FormAudience>(),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    publishedAt: integer('published_at', { mode: 'timestamp_ms' }),
    closedAt: integer('closed_at', { mode: 'timestamp_ms' }),
  },
  (table) => [index('forms_status_idx').on(table.status, table.createdAt)],
)

/**
 * One question on a form.
 *
 * `key` is stable for the life of the form and names the answer's CSV column;
 * reordering moves `position`, not the key. `options` holds a JSON array of
 * strings for `choice` and `multi-choice`; `scale` is fixed 1–5 with optional
 * endpoint labels, so there are no numbers to validate beyond the range.
 */
export const formQuestions = sqliteTable(
  'form_questions',
  {
    id: text('id').primaryKey(),
    formId: text('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    position: integer('position').notNull(),
    type: text('type').notNull().$type<FormQuestionType>(),
    prompt: text('prompt').notNull(),
    help: text('help'),
    required: integer('required', { mode: 'boolean' }).notNull().default(false),
    options: text('options_json'),
    scaleLowLabel: text('scale_low_label'),
    scaleHighLabel: text('scale_high_label'),
  },
  (table) => [
    uniqueIndex('form_questions_form_key_idx').on(table.formId, table.key),
    index('form_questions_form_position_idx').on(table.formId, table.position),
  ],
)

/** The people a `selected` form is for. Ignored when the audience is `all`. */
export const formAudience = sqliteTable(
  'form_audience',
  {
    formId: text('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.formId, table.userId] })],
)

/**
 * Whether one person saw, dismissed or answered a form.
 *
 * This is the denominator: "three answers" and "three answers out of forty who
 * saw the banner" are different facts about the beta.
 */
export const formParticipation = sqliteTable(
  'form_participation',
  {
    formId: text('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    shownAt: integer('shown_at', { mode: 'timestamp_ms' }),
    dismissedAt: integer('dismissed_at', { mode: 'timestamp_ms' }),
    submittedAt: integer('submitted_at', { mode: 'timestamp_ms' }),
  },
  (table) => [primaryKey({ columns: [table.formId, table.userId] })],
)

/** One response per person per form, editable until the form closes. */
export const formResponses = sqliteTable(
  'form_responses',
  {
    id: text('id').primaryKey(),
    formId: text('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    submittedAt: integer('submitted_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex('form_responses_form_user_idx').on(table.formId, table.userId),
    index('form_responses_form_idx').on(table.formId, table.submittedAt),
  ],
)

/** The typed answer to one question; the column used depends on its type. */
export const formAnswers = sqliteTable(
  'form_answers',
  {
    id: text('id').primaryKey(),
    responseId: text('response_id')
      .notNull()
      .references(() => formResponses.id, { onDelete: 'cascade' }),
    questionId: text('question_id')
      .notNull()
      .references(() => formQuestions.id, { onDelete: 'cascade' }),
    valueText: encryptedText('value_text'),
    valueNumber: integer('value_number'),
    valueChoices: encryptedText('value_choices_json'),
  },
  (table) => [
    uniqueIndex('form_answers_response_question_idx').on(
      table.responseId,
      table.questionId,
    ),
  ],
)

export type User = typeof users.$inferSelect
export type Invite = typeof invites.$inferSelect
export type AccessRequest = typeof accessRequests.$inferSelect
export type InviteRedemption = typeof inviteRedemptions.$inferSelect
export type Feedback = typeof feedback.$inferSelect
export type Form = typeof forms.$inferSelect
export type FormQuestion = typeof formQuestions.$inferSelect
export type FormResponse = typeof formResponses.$inferSelect
export type FormAnswer = typeof formAnswers.$inferSelect
export type Session = typeof sessions.$inferSelect
export type Account = typeof accounts.$inferSelect
export type AppSettings = typeof appSettings.$inferSelect
export type Conversation = typeof conversations.$inferSelect
export type Message = typeof messages.$inferSelect
export type Attachment = typeof attachments.$inferSelect
export type SenderProfile = typeof senderProfiles.$inferSelect
export type SenderSignal = typeof senderSignals.$inferSelect
export type Contact = typeof contacts.$inferSelect
export type ContactContext = typeof contactContexts.$inferSelect
export type ContactOrganizationRow = typeof contactOrganizations.$inferSelect
export type OrganizationLabelRow = typeof organizationLabels.$inferSelect
export type OrganizationRuleRow = typeof organizationRules.$inferSelect
export type FormParticipation = typeof formParticipation.$inferSelect
export type Decision = typeof decisions.$inferSelect
export type ContextRevision = typeof contextRevisions.$inferSelect
export type Concept = typeof concepts.$inferSelect
export type ScheduledSend = typeof scheduledSends.$inferSelect
