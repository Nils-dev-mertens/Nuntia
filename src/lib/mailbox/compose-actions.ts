/**
 * Compose's server side, shared by the full page and the inbox overlay.
 *
 * These lived in `routes/compose.tsx` until the design made composing a window
 * over the inbox. Two routes now need the same three calls, and a route module
 * importing another route module would drag the one route's component tree (and
 * its router registration) along with it.
 */

import { createServerFn } from '@tanstack/react-start'

import type { ComposeInput } from '#/components/compose.tsx'
import type { RecipientSuggestion } from '#/components/recipient-field.tsx'
import { getSession, listAccounts, ownsAccount } from '#/lib/auth/index.ts'
import { listContactSuggestions } from '#/lib/contacts/index.ts'
import type { RecipientAddress } from '#/lib/mail/address.ts'
import { parseRecipient } from '#/lib/mail/address.ts'
import { hasSignatureMarkup, sanitizeSignatureHtml } from '#/lib/mail/index.ts'
import type { ConceptDraft } from '#/lib/mailbox/concepts.ts'
import {
  deleteConcept,
  listConcepts,
  saveConcept,
} from '#/lib/mailbox/concepts.ts'
import type { ScheduledSendInfo } from '#/lib/mailbox/scheduler.ts'
import {
  cancelScheduledSend,
  dispatchDueScheduledSends,
  listScheduledSends,
  scheduleMessage,
} from '#/lib/mailbox/scheduler.ts'
import {
  sendNewMessage,
  resolveNewMessageStyle,
} from '#/lib/mailbox/send-new.ts'

/**
 * Which mailboxes the message may leave from, and who the user has written to
 * before. Both are per-person: the suggestions are the addresses from *their*
 * mailboxes, and their own addresses are left out of the list.
 */
export const loadComposeState = createServerFn({ method: 'GET' }).handler(
  async (): Promise<
    | { signedIn: false }
    | {
        signedIn: true
        accounts: Array<{ id: string; email: string }>
        suggestions: RecipientSuggestion[]
        concepts: ConceptDraft[]
        scheduled: ScheduledSendInfo[]
      }
  > => {
    const session = await getSession()
    if (!session) return { signedIn: false }

    // Due scheduled sends leave through the ordinary send path. A failure here
    // (a provider refusing one row) is recorded on the row itself and must not
    // keep the composer from opening.
    try {
      await dispatchDueScheduledSends(session.userId)
    } catch (error) {
      console.warn('[compose] dispatching scheduled sends failed:', error)
    }

    const accounts = await listAccounts(session.userId)
    const suggestions = await listContactSuggestions(
      accounts.map((account) => account.id),
      accounts.flatMap((account) => [account.id, account.email]),
    )

    const [concepts, scheduled] = await Promise.all([
      listConcepts(session.userId),
      listScheduledSends(session.userId),
    ])

    return {
      signedIn: true,
      accounts: accounts.map((account) => ({
        id: account.id,
        email: account.email,
      })),
      suggestions: suggestions.map((suggestion) => ({
        email: suggestion.email,
        name: suggestion.name,
      })),
      concepts,
      scheduled,
    }
  },
)

/**
 * The greeting and signature these recipients would get.
 *
 * The same function the send uses, called from the same inputs, so the panel the
 * composer shows cannot disagree with the message that goes out. Scoped to the
 * user's own mailboxes: the account id arrives from the browser.
 */
export const loadStylePreview = createServerFn({ method: 'GET' })
  .validator((data: { accountId: string; recipients: string[] }) => data)
  .handler(
    async ({
      data,
    }): Promise<{
      greeting: string | null
      signature: string | null
      signatureHtml: string | null
    }> => {
      const session = await getSession()
      if (!session)
        return { greeting: null, signature: null, signatureHtml: null }

      // A rich signature is returned twice: as stored (the text part of the
      // outgoing message reads its plain-text shadow) and sanitised, for the
      // preview to render. Sanitising here means the browser never has to.
      const empty = { greeting: null, signature: null, signatureHtml: null }

      try {
        const accountId = data.accountId.trim().toLowerCase()
        if (!(await ownsAccount(session.userId, accountId))) return empty

        // The composer sends the same entries it previews — bare addresses or
        // `Name <address>` — so both are parsed here and junk is simply not a
        // recipient yet, exactly as at send time.
        const entries = Array.isArray(data.recipients)
          ? data.recipients.filter(
              (recipient): recipient is string =>
                typeof recipient === 'string' && recipient.trim().length > 0,
            )
          : []
        const recipients: RecipientAddress[] = entries
          .map((entry) => parseRecipient(entry))
          .filter((recipient): recipient is RecipientAddress => recipient !== null)

        const style = await resolveNewMessageStyle(accountId, recipients)

        return {
          greeting: style.greeting,
          signature: style.signature,
          signatureHtml: hasSignatureMarkup(style.signature)
            ? sanitizeSignatureHtml(style.signature) || null
            : null,
        }
      } catch (error) {
        // A preview is a nicety; failing to build one must not break the page.
        console.warn('[compose] could not resolve the message style:', error)
        return empty
      }
    },
  )

/**
 * Save the in-progress new thread as a concept, so closing the composer
 * without sending does not lose the body. Called by the composer's debounced
 * auto-save whenever a body is present.
 */
export const saveConceptAction = createServerFn({ method: 'POST' })
  .validator(
    (data: Omit<ConceptDraft, 'id' | 'updatedAt'> & { accountId: string }) =>
      data,
  )
  .handler(
    async ({
      data,
    }): Promise<{ error: string | null; concept: ConceptDraft | null }> => {
      const session = await getSession()
      if (!session) return { error: 'You are not signed in.', concept: null }

      try {
        const concept = await saveConcept({
          userId: session.userId,
          accountId: data.accountId,
          to: data.to,
          cc: data.cc,
          bcc: data.bcc,
          subject: data.subject,
          body: data.body,
          attachments: data.attachments,
        })
        return { error: null, concept }
      } catch (error) {
        return {
          error:
            error instanceof Error
              ? error.message
              : 'Could not save the concept.',
          concept: null,
        }
      }
    },
  )

/** Discard a concept — after the message was sent or scheduled, or on request. */
export const deleteConceptAction = createServerFn({ method: 'POST' })
  .validator((data: { accountId: string }) => data)
  .handler(async ({ data }): Promise<{ error: string | null }> => {
    const session = await getSession()
    if (!session) return { error: 'You are not signed in.' }

    try {
      await deleteConcept(session.userId, data.accountId)
      return { error: null }
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? error.message
            : 'Could not delete the concept.',
      }
    }
  })

/**
 * Schedule the composed message to send later instead of now.
 *
 * `sendAt` arrives as epoch milliseconds from the composer's datetime picker.
 */
export const scheduleMessageAction = createServerFn({ method: 'POST' })
  .validator((data: ComposeInput & { sendAt: number }) => data)
  .handler(
    async ({
      data,
    }): Promise<{
      error: string | null
      scheduled: ScheduledSendInfo | null
    }> => {
      const session = await getSession()
      if (!session) {
        return { error: 'You are not signed in.', scheduled: null }
      }

      try {
        const scheduled = await scheduleMessage({
          userId: session.userId,
          accountId: data.accountId,
          to: data.to,
          cc: data.cc,
          bcc: data.bcc,
          subject: data.subject,
          body: data.body,
          attachments: data.attachments,
          sendAt: data.sendAt,
        })
        return { error: null, scheduled }
      } catch (error) {
        return {
          error:
            error instanceof Error
              ? error.message
              : 'Could not schedule the message.',
          scheduled: null,
        }
      }
    },
  )

/** Cancel a pending scheduled send from the composer's list. */
export const cancelScheduledSendAction = createServerFn({ method: 'POST' })
  .validator((data: { id: string }) => data)
  .handler(
    async ({ data }): Promise<{ error: string | null; cancelled: boolean }> => {
      const session = await getSession()
      if (!session) return { error: 'You are not signed in.', cancelled: false }

      try {
        const cancelled = await cancelScheduledSend(session.userId, data.id)
        return { error: null, cancelled }
      } catch (error) {
        return {
          error:
            error instanceof Error
              ? error.message
              : 'Could not cancel the scheduled message.',
          cancelled: false,
        }
      }
    },
  )

export const sendMessageAction = createServerFn({ method: 'POST' })
  .validator((data: ComposeInput) => data)
  .handler(
    async ({
      data,
    }): Promise<{ error: string | null; threadId: string | null }> => {
      const session = await getSession()
      if (!session) {
        return { error: 'You are not signed in.', threadId: null }
      }

      try {
        const result = await sendNewMessage({
          userId: session.userId,
          accountId: data.accountId,
          to: data.to,
          cc: data.cc,
          bcc: data.bcc,
          subject: data.subject,
          body: data.body,
          attachments: data.attachments,
          newContacts: data.contactDetails,
        })

        return { error: null, threadId: result.threadId }
      } catch (error) {
        console.error('[compose] send failed:', error)
        return {
          error:
            error instanceof Error
              ? error.message
              : 'Could not send the message.',
          threadId: null,
        }
      }
    },
  )
