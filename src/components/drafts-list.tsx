/**
 * The inbox's drafts section: every auto-saved concept, across all of the
 * user's mailboxes, shown in the list column when the sidebar's Drafts row
 * is selected.
 *
 * Concepts are the composer's unsent new threads, saved as the user types.
 * A row opens the compose page on that mailbox, where the existing resume
 * effect restores the draft, and the trash button discards it.
 */

import { useState } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { Paperclip, Trash2 } from 'lucide-react'

import { deleteDraftAction } from '#/lib/mailbox/drafts-actions.ts'
import type { DraftSummary } from '#/lib/mailbox/drafts-actions.ts'
import {
  draftSnippet,
  draftsSubtitle,
  relativeDraftTime,
} from '#/lib/mailbox/draft-view.ts'

export function DraftsList({ drafts }: { drafts: DraftSummary[] }) {
  const router = useRouter()
  const navigate = useNavigate()
  const [error, setError] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  async function removeDraft(id: string) {
    if (deletingId) return
    setDeletingId(id)
    setError(null)
    try {
      const result = await deleteDraftAction({ data: { id } })
      if (result.error) {
        setError(result.error)
      } else {
        await router.invalidate()
      }
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
      <header>
        <h1 className="text-2xl font-bold">Drafts</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {draftsSubtitle(drafts.length)}
        </p>
      </header>

      {error ? (
        <p className="mt-4 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {drafts.length === 0 ? (
        <p className="mt-6 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
          No drafts yet — close the composer with an unsent message and it
          lands here.
        </p>
      ) : (
        <ul className="mt-6 divide-y divide-border rounded-lg border border-border bg-card">
          {drafts.map((draft) => (
            <li key={draft.id} className="flex items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  void navigate({
                    to: '/compose',
                    search: { account: draft.accountId },
                  })
                }
                className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">
                    {draft.to.length > 0
                      ? draft.to.join(', ')
                      : 'No recipients'}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {draft.subject || '(no subject)'}
                  </span>
                  <span className="mt-0.5 block line-clamp-2 text-xs text-muted-foreground">
                    {draftSnippet(draft.body)}
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span className="truncate">{draft.accountEmail}</span>
                    <time dateTime={draft.updatedAt}>
                      {relativeDraftTime(draft.updatedAt)}
                    </time>
                    {draft.attachmentsCount > 0 ? (
                      <span className="inline-flex items-center gap-1">
                        <Paperclip
                          aria-hidden="true"
                          className="size-3 shrink-0"
                        />
                        {draft.attachmentsCount}
                      </span>
                    ) : null}
                  </span>
                </span>
              </button>
              <button
                type="button"
                aria-label="Delete draft"
                title="Delete draft"
                disabled={deletingId !== null}
                onClick={() => void removeDraft(draft.id)}
                className="mr-3 flex size-8 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground transition-colors hover:bg-muted hover:text-destructive disabled:opacity-50"
              >
                <Trash2 aria-hidden="true" className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
