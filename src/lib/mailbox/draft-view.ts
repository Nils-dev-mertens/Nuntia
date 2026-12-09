/**
 * Pure view helpers for the drafts section: the snippet a row shows of a saved
 * concept, and the relative time of its last auto-save.
 */

/** Collapse a body into one snippet line for a list row. */
export function draftSnippet(body: string, maxLength = 160): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxLength) return flat
  return flat.slice(0, maxLength - 1).trimEnd() + '…'
}

/**
 * "just now", "5m ago", "3h ago", "yesterday", "4d ago", then the absolute
 * date once a week has passed.
 */
export function relativeDraftTime(
  iso: string,
  now: Date = new Date(),
): string {
  const then = new Date(iso)
  if (Number.isNaN(then.getTime())) return ''

  const minutes = Math.floor((now.getTime() - then.getTime()) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + 'm ago'

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h ago'

  const days = Math.floor(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 7) return days + 'd ago'

  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: now.getFullYear() === then.getFullYear() ? undefined : 'numeric',
  }).format(then)
}

/** The header subtitle: how many unsent threads are waiting, and why. */
export function draftsSubtitle(count: number): string {
  return (
    count +
    ' unsent ' +
    (count === 1 ? 'thread' : 'threads') +
    ' — saved automatically as you type'
  )
}
