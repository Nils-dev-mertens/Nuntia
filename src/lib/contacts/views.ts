/**
 * The collections rail's smart views, in pure form.
 *
 * The contacts page keeps one of these views active and filters the directory
 * with `contactMatchesView`. Kept browser-safe on purpose — no database, no
 * `node:crypto` — so the route and its tests share this module without a DOM.
 */

import type { ConversationState } from '#/lib/conversation-state.ts'

export type ContactView = 'all' | 'recent' | 'needs-follow-up' | 'no-reply'

/** Order the rail lists the views in. */
export const VIEW_ORDER: ContactView[] = [
  'all',
  'recent',
  'needs-follow-up',
  'no-reply',
]

export const VIEW_LABELS: Record<ContactView, string> = {
  all: 'All contacts',
  recent: 'Recently contacted',
  'needs-follow-up': 'Needs follow-up',
  'no-reply': 'No reply',
}

/** "Recently contacted" means touched within this many days. */
export const RECENT_WINDOW_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

/** The slice of a directory row a view can be decided from. */
export type ContactViewSubject = {
  lastInteractionAt: string | null
  latestThreadState: ConversationState | null
  latestThreadReplyable: boolean | null
}

/**
 * Whether one contact belongs to a smart view.
 *
 * `all` matches everyone; `recent` looks at the last interaction being within
 * the window (a contact at exactly the boundary still counts); `needs-follow-up`
 * is a newest thread in `needs-action`, where the other party is waiting on the
 * user; `no-reply` is a newest thread that cannot be replied to at all. Null
 * fields (a note-only contact with no threads) match only `all`.
 */
export function contactMatchesView(
  contact: ContactViewSubject,
  view: ContactView,
  now: Date = new Date(),
): boolean {
  switch (view) {
    case 'all':
      return true
    case 'recent': {
      if (!contact.lastInteractionAt) return false
      const at = new Date(contact.lastInteractionAt).getTime()
      if (Number.isNaN(at)) return false
      return now.getTime() - at <= RECENT_WINDOW_DAYS * DAY_MS
    }
    case 'needs-follow-up':
      return contact.latestThreadState === 'needs-action'
    case 'no-reply':
      return contact.latestThreadReplyable === false
  }
}

/**
 * The swatch dot colour for a tag.
 *
 * Tags carry no stored colour, so one is derived: the lowercased tag is hashed
 * to a hue and rendered as an HSL string, which keeps the same tag on the same
 * dot in every list without a migration.
 */
export function tagColor(tag: string): string {
  let hash = 0
  const folded = tag.toLowerCase()
  for (let index = 0; index < folded.length; index++) {
    hash = (hash * 31 + folded.charCodeAt(index)) % 360
  }
  const hue = ((hash % 360) + 360) % 360
  return `hsl(${hue} 70% 55%)`
}
