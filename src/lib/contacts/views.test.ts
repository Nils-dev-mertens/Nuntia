import { describe, expect, test } from 'bun:test'

import {
  contactMatchesView,
  RECENT_WINDOW_DAYS,
  tagColor,
  VIEW_LABELS,
  VIEW_ORDER,
} from './views.ts'
import type { ContactViewSubject } from './views.ts'

const NOW = new Date('2026-12-09T12:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString()
}

function subject(
  overrides: Partial<ContactViewSubject> = {},
): ContactViewSubject {
  return {
    lastInteractionAt: null,
    latestThreadState: null,
    latestThreadReplyable: null,
    ...overrides,
  }
}

describe('contactMatchesView', () => {
  test('all matches everyone, including note-only contacts', () => {
    expect(contactMatchesView(subject(), 'all', NOW)).toBe(true)
    expect(
      contactMatchesView(
        subject({ lastInteractionAt: daysAgo(400) }),
        'all',
        NOW,
      ),
    ).toBe(true)
  })

  test('recent matches within the window, boundary included', () => {
    expect(
      contactMatchesView(
        subject({ lastInteractionAt: daysAgo(0) }),
        'recent',
        NOW,
      ),
    ).toBe(true)
    expect(
      contactMatchesView(
        subject({ lastInteractionAt: daysAgo(29) }),
        'recent',
        NOW,
      ),
    ).toBe(true)
    expect(
      contactMatchesView(
        subject({ lastInteractionAt: daysAgo(RECENT_WINDOW_DAYS) }),
        'recent',
        NOW,
      ),
    ).toBe(true)
  })

  test('recent excludes older than the window and missing dates', () => {
    expect(
      contactMatchesView(
        subject({ lastInteractionAt: daysAgo(RECENT_WINDOW_DAYS + 1) }),
        'recent',
        NOW,
      ),
    ).toBe(false)
    expect(contactMatchesView(subject(), 'recent', NOW)).toBe(false)
    expect(
      contactMatchesView(
        subject({ lastInteractionAt: 'not-a-date' }),
        'recent',
        NOW,
      ),
    ).toBe(false)
  })

  test('needs-follow-up matches only a needs-action newest thread', () => {
    expect(
      contactMatchesView(
        subject({ latestThreadState: 'needs-action' }),
        'needs-follow-up',
        NOW,
      ),
    ).toBe(true)
    for (const state of [
      'waiting-for-reply',
      'informational',
      'low-priority',
    ] as const) {
      expect(
        contactMatchesView(
          subject({ latestThreadState: state }),
          'needs-follow-up',
          NOW,
        ),
      ).toBe(false)
    }
    expect(contactMatchesView(subject(), 'needs-follow-up', NOW)).toBe(false)
  })

  test('no-reply matches only a non-replyable newest thread', () => {
    expect(
      contactMatchesView(
        subject({ latestThreadReplyable: false }),
        'no-reply',
        NOW,
      ),
    ).toBe(true)
    expect(
      contactMatchesView(
        subject({ latestThreadReplyable: true }),
        'no-reply',
        NOW,
      ),
    ).toBe(false)
    expect(contactMatchesView(subject(), 'no-reply', NOW)).toBe(false)
  })
})

describe('view rail metadata', () => {
  test('every view has an order entry and a label', () => {
    expect(VIEW_ORDER).toEqual(['all', 'recent', 'needs-follow-up', 'no-reply'])
    for (const view of VIEW_ORDER) {
      expect(VIEW_LABELS[view].length).toBeGreaterThan(0)
    }
  })
})

describe('tagColor', () => {
  test('is deterministic and case-insensitive per tag', () => {
    expect(tagColor('CLIENT')).toBe(tagColor('client'))
    expect(tagColor('client')).toBe(tagColor('client'))
  })

  test('returns a valid hsl string', () => {
    for (const tag of ['client', 'partner', 'team', 'vendor', '']) {
      expect(tagColor(tag)).toMatch(/^hsl\(\d{1,3} 70% 55%\)$/)
      const hue = Number(tagColor(tag).match(/^hsl\((\d{1,3})/)?.[1])
      expect(hue).toBeGreaterThanOrEqual(0)
      expect(hue).toBeLessThanOrEqual(359)
    }
  })

  test('different tags can map to different hues', () => {
    const colors = new Set(
      ['client', 'partner', 'team', 'vendor', 'prospect', 'priority'].map(
        tagColor,
      ),
    )
    expect(colors.size).toBeGreaterThan(1)
  })
})
