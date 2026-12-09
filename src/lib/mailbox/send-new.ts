/**
 * Sending a brand-new message.
 *
 * The user types only the message. The greeting and signature are restored the
 * same way a reply restores them, from the same profile the reply path reads: a
 * sender the user has tuned gets their pair, otherwise the account-wide default,
 * otherwise how the user signed their own most recent sent mail. There is no
 * thread to quote, so the only difference from a reply is the missing quote —
 * not the missing salutation.
 *
 * What is shared with the reply path is everything that protects the send: the
 * ownership check, the recipient validation and the attachment limits.
 *
 * One consequence of the provider seam: Gmail returns the new thread id and the
 * message is pulled straight back into the database, so the composer can open
 * it. Graph's `sendMail` answers 202 with no identifier, so that send lands on
 * the inbox and appears on the next sync.
 */

import { assertOwnedAccount } from '#/lib/auth/accounts.ts'
import {
  contactNamesForEmails,
  recordContactedRecipients,
} from '#/lib/contacts/index.ts'
import {
  getLastOwnMessageStyle,
  getParsingProfileContext,
  resolveReplyStyle,
} from '#/lib/conversation/index.ts'
import type { ReplyStyle } from '#/lib/conversation/index.ts'
import type { RecipientAddress } from '#/lib/mail/address.ts'
import { parseRecipient } from '#/lib/mail/address.ts'
import {
  applyGreetingName,
  composeNewMessage,
  GREETING_NAME_TOKEN,
  nameFromAddress,
} from '#/lib/mail/index.ts'

import { decodeAttachmentUploads } from './attachment-uploads.ts'
import type { AttachmentUpload } from './attachment-uploads.ts'
import { createMailboxClientFor } from './provider.ts'

/** Raised when a new message cannot be sent; the sentence is shown verbatim. */
export class NewMessageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NewMessageError'
  }
}

export type NewMessageInput = {
  userId: string
  /** The mailbox the message leaves from. */
  accountId: string
  /**
   * Recipient entries as the composer holds them: bare addresses or
   * `Name <address>`. Parsed with the shared parser before anything is sent.
   */
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments?: AttachmentUpload[]
  /**
   * Optional details the user entered for recipients they had not written to
   * before (the composer's new-contact card). Persisted after a successful
   * send, never allowed to fail it.
   */
  newContacts?: NewContactDetails[]
}

/** What the new-contact card collected for one unknown recipient. */
export type NewContactDetails = {
  email: string
  roleCompany?: string
  /** Free-text context note, stored as the contact's current work. */
  context?: string
}

export type NewMessageResult = {
  /** The provider thread the message created, when it reports one. */
  threadId: string | null
  /** The mailbox it left from, for a follow-up load. */
  accountId: string
}

export const MAX_RECIPIENTS = 50
export const MAX_SUBJECT_LENGTH = 300
export const MAX_BODY_LENGTH = 500_000

/**
 * Normalise one address list, refusing junk and duplicates.
 *
 * Each entry may be a bare address or `Name <address>`; the shared parser in
 * `address.ts` decides what is valid, so the composer and the send cannot
 * disagree about it. Case is folded for the duplicate check only: `Alice@`
 * and `alice@` are the same recipient, but the address is sent as the user
 * typed it, and a name the user gave travels with it.
 *
 * Exported because the concept and scheduled-send stores validate the same
 * fields with the same sentences before anything is persisted.
 */
export function parseAddresses(
  values: string[],
  label: 'To' | 'Cc' | 'Bcc',
): RecipientAddress[] {
  if (!Array.isArray(values)) {
    throw new NewMessageError(`${label} must be a list of addresses.`)
  }
  if (values.length > MAX_RECIPIENTS) {
    throw new NewMessageError(
      `Add no more than ${MAX_RECIPIENTS} addresses to ${label}.`,
    )
  }

  const seen = new Set<string>()
  const out: RecipientAddress[] = []

  for (const raw of values) {
    if (typeof raw !== 'string') {
      throw new NewMessageError(`${label} contains an invalid address.`)
    }
    const entry = raw.trim()
    if (!entry) continue

    const recipient = parseRecipient(entry)
    if (!recipient) {
      throw new NewMessageError(`${entry} is not a valid email address.`)
    }

    const key = recipient.email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(recipient)
  }

  return out
}

/**
 * The greeting and signature a message to these recipients goes out with.
 *
 * Same three sources, same order, same function as the reply path — a sender
 * with a style switched on wins, then the account default, then the user's own
 * last sent mail in this mailbox. The first recipient picks the sender-specific
 * style, because that is who the message is addressed to. Exported because the
 * composer shows exactly what will be added, and a preview computed differently
 * from the send is a preview that lies.
 */
export async function resolveNewMessageStyle(
  accountId: string,
  recipients: RecipientAddress[],
): Promise<ReplyStyle> {
  const key = recipients[0]?.email.trim().toLowerCase() ?? ''

  const [context, lastOwnerMessage] = await Promise.all([
    getParsingProfileContext(accountId),
    getLastOwnMessageStyle(accountId),
  ])

  const style = resolveReplyStyle({
    account: context.replyStyles.account,
    sender: key ? context.replyStyles.senders[key] : null,
    lastOwnerMessage,
  })

  // `{name}` and `{fullname}` are filled for every recipient, so the preview and
  // the send resolve them from the same inputs. A name the user explicitly gave
  // the recipient wins over the contact record; a recipient with neither falls
  // back to a name read from the address, never to an empty slot: the greeting
  // must list everyone it is addressed to.
  const names =
    recipients.length > 0 && GREETING_NAME_TOKEN.test(style.greeting ?? '')
      ? await contactNamesForEmails(
          accountId,
          recipients.map((recipient) => recipient.email),
        )
      : new Map<string, string>()

  return {
    ...style,
    greeting: applyGreetingName(
      style.greeting,
      recipients.map((recipient) => {
        const provided = recipient.name?.trim()
        if (provided) return provided
        return (
          names.get(recipient.email.trim().toLowerCase()) ??
          nameFromAddress(recipient.email)
        )
      }),
    ),
  }
}

/**
 * Send one new message.
 *
 * `attachments` arrive as base64 from the composer and are decoded here, before
 * any provider sees them, so the limits are enforced in one place.
 */
export async function sendNewMessage(
  input: NewMessageInput,
  /**
   * How the mailbox client is built. Injectable so tests can drive the whole
   * send path — ownership check, validation, provider call — without a
   * credential in the environment.
   */
  deps: { clientFor?: typeof createMailboxClientFor } = {},
): Promise<NewMessageResult> {
  const clientFor = deps.clientFor ?? createMailboxClientFor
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

  const attachments = decodeAttachmentUploads(
    input.attachments ?? [],
    'message',
  )
  if (!body.trim() && attachments.length === 0) {
    throw new NewMessageError('Cannot send an empty message.')
  }

  const client = await clientFor(accountId)
  if (!client) {
    throw new NewMessageError(
      'This mailbox needs reconnecting before it can send mail.',
    )
  }
  if (!client.sendNewMessage) {
    throw new NewMessageError('This mailbox cannot send a new message.')
  }

  // The first To recipient decides the style, which is what "who is this going
  // to" means when there is more than one. Every addressed recipient — To, Cc
  // and Bcc — fills the names in the greeting, because all of them read it.
  const addressed = [...to, ...cc, ...bcc]
  const style = await resolveNewMessageStyle(accountId, addressed)
  const composed = composeNewMessage({
    body,
    greeting: style.greeting,
    signature: style.signature,
  })

  let result
  try {
    result = await client.sendNewMessage({
      subject,
      to,
      cc,
      bcc,
      text: composed.text,
      html: composed.html ?? '',
      attachments,
    })
  } catch (error) {
    // Provider errors are already sentences aimed at the user (a revoked grant,
    // an oversized attachment on Outlook). Anything else keeps its own text.
    throw new NewMessageError(
      error instanceof Error ? error.message : 'Could not send the message.',
    )
  }

  // The recipient list is the address book the next new message offers, so the
  // people just written to belong in it whether or not the sync below succeeds.
  // A name the user gave a recipient is stored with it; one they did not never
  // erases a name the mail already learned. A failure here must not turn a
  // delivered message into an error either.
  try {
    await recordContactedRecipients(accountId, [...to, ...cc, ...bcc])
  } catch (error) {
    console.warn('[send] the recipients could not be remembered:', error)
  }

  // The new-contact card's company/role and context notes belong to the same
  // address book entry, persisted as the user's own words so a later automatic
  // refresh cannot overwrite them.
  if (input.newContacts && input.newContacts.length > 0) {
    try {
      const { getContactContext, saveContactContext } = await import(
        '#/lib/contacts/context.ts'
      )
      for (const contact of input.newContacts) {
        const roleCompany = contact.roleCompany?.trim() ?? ''
        const currentWork = contact.context?.trim() ?? ''
        if (!roleCompany && !currentWork) continue

        // Merge over what is already known rather than replacing it: the
        // sidebar's notes about this person are the user's too.
        const existing = await getContactContext(input.userId, contact.email)
        await saveContactContext(
          input.userId,
          contact.email,
          {
            roleCompany: roleCompany || existing?.roleCompany || '',
            relationship: existing?.relationship ?? '',
            topics: existing?.topics ?? '',
            currentWork: currentWork || existing?.currentWork || '',
            importance: existing?.importance ?? null,
          },
          'user',
        )
      }
    } catch (error) {
      console.warn('[send] the new contact details could not be saved:', error)
    }
  }

  // Pull the new thread in so the composer can open it. A failure here must not
  // turn a delivered message into an error the user might resend.
  if (result.threadId) {
    try {
      const { refreshThread } = await import('#/lib/gmail/send.ts')
      await refreshThread(client, accountId, result.threadId)
    } catch (error) {
      console.warn('[send] the sent thread could not be stored:', error)
    }
  }

  return { threadId: result.threadId, accountId }
}
