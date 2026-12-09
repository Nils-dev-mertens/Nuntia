/**
 * Write a new message.
 *
 * A page rather than only the inbox's window: this is the deep link, and the
 * fallback for a place that has no shell around it. The window itself lives in
 * `components/compose-overlay.tsx` and uses the same calls.
 */

import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'

import { Compose } from '#/components/compose.tsx'
import {
  cancelScheduledSendAction,
  deleteConceptAction,
  loadComposeState,
  loadStylePreview,
  saveConceptAction,
  scheduleMessageAction,
  sendMessageAction,
} from '#/lib/mailbox/compose-actions.ts'

export const Route = createFileRoute('/compose')({
  // `?to=a@b.com` prefills the recipient field — the contact page's Message
  // button links here. `?account=<id>` starts the composer on that mailbox,
  // so the inbox's drafts section rows can deep-link back into the saved draft. Only
  // the page route reads them; the inbox overlay does not.
  validateSearch: (
    search: Record<string, unknown>,
  ): { to?: string; account?: string } => ({
    to: typeof search.to === 'string' ? search.to : undefined,
    account: typeof search.account === 'string' ? search.account : undefined,
  }),
  loader: async () => {
    const state = await loadComposeState()
    if (!state.signedIn) throw redirect({ to: '/sign-in' })
    return state
  },
  component: ComposePage,
})

function ComposePage() {
  const { accounts, suggestions, concepts, scheduled } = Route.useLoaderData()
  const { to: initialTo, account } = Route.useSearch()
  const router = useRouter()

  return (
    <Compose
      accounts={accounts}
      suggestions={suggestions}
      concepts={concepts}
      scheduled={scheduled}
      initialTo={initialTo}
      initialAccountId={account}
      loadStyle={(input) => loadStylePreview({ data: input })}
      onSaveConcept={(input) => saveConceptAction({ data: input })}
      onDeleteConcept={(accountId) =>
        deleteConceptAction({ data: { accountId } })
      }
      onSchedule={(input) => scheduleMessageAction({ data: input })}
      onCancelScheduled={(id) => cancelScheduledSendAction({ data: { id } })}
      submit={async (input) => {
        const result = await sendMessageAction({ data: input })

        if (!result.error) {
          // The inbox and the thread both come from loader data: invalidate
          // before moving on, or the new conversation is not in the router's
          // cache yet and the detail page renders not-found.
          await router.invalidate()

          if (result.threadId) {
            await router.navigate({
              to: '/conversations/$providerThreadId',
              params: { providerThreadId: result.threadId },
            })
          } else {
            // Graph's send reports no thread id; the message appears on the
            // next sync, so the list is the honest destination.
            await router.navigate({ to: '/' })
          }
        }

        return result
      }}
    />
  )
}
