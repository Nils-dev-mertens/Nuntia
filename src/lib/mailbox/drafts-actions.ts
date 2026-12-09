/**
 * The drafts section's server side: every auto-saved concept across the
 * user's mailboxes, and the list's discard button.
 */

import { createServerFn } from '@tanstack/react-start'

import { getSession, listAccounts } from '#/lib/auth/index.ts'
import { deleteConceptById, listConcepts } from '#/lib/mailbox/concepts.ts'

/** One row of the drafts list: a concept shaped for display. */
export type DraftSummary = {
  id: string
  accountId: string
  /** The mailbox's address, so the row can say where the draft lives. */
  accountEmail: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachmentsCount: number
  /** ISO string of the last auto-save. */
  updatedAt: string
}

export type DraftsData =
  | { signedIn: false }
  | {
      signedIn: true
      drafts: DraftSummary[]
      accounts: Array<{ id: string; email: string }>
    }

export const fetchDrafts = createServerFn({ method: 'GET' }).handler(
  async (): Promise<DraftsData> => {
    const session = await getSession()
    if (!session) return { signedIn: false }

    const [concepts, accounts] = await Promise.all([
      listConcepts(session.userId),
      listAccounts(session.userId),
    ])

    // A concept stores the account id; the row wants the address to read.
    const emailByAccountId = new Map(
      accounts.map((account) => [account.id, account.email]),
    )

    return {
      signedIn: true,
      drafts: concepts.map((concept) => ({
        id: concept.id,
        accountId: concept.accountId,
        accountEmail:
          emailByAccountId.get(concept.accountId) ?? concept.accountId,
        to: concept.to,
        cc: concept.cc,
        bcc: concept.bcc,
        subject: concept.subject,
        body: concept.body,
        attachmentsCount: concept.attachments.length,
        updatedAt: concept.updatedAt.toISOString(),
      })),
      accounts: accounts.map((account) => ({
        id: account.id,
        email: account.email,
      })),
    }
  },
)

/** How many concepts the sidebar's Drafts row counts. One indexed read. */
export const fetchDraftCount = createServerFn({ method: 'GET' }).handler(
  async (): Promise<{ signedIn: false } | { signedIn: true; count: number }> => {
    const session = await getSession()
    if (!session) return { signedIn: false }

    const concepts = await listConcepts(session.userId)
    return { signedIn: true, count: concepts.length }
  },
)

/**
 * Discard one draft from the list. The id arrives from the browser, so the
 * delete is ownership-scoped inside `deleteConceptById`.
 */
export const deleteDraftAction = createServerFn({ method: 'POST' })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }): Promise<{ error: string | null }> => {
    const session = await getSession()
    if (!session) return { error: 'You are not signed in.' }

    if (typeof data.id !== 'string' || !data.id.trim()) {
      return { error: 'That is not a draft.' }
    }

    try {
      await deleteConceptById(session.userId, data.id)
      return { error: null }
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? error.message
            : 'Could not delete the draft.',
      }
    }
  })
