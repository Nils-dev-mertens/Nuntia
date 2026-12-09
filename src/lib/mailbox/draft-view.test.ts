import { describe, expect, test } from 'bun:test'

import {
  draftSnippet,
  draftsSubtitle,
  relativeDraftTime,
} from './draft-view.ts'

describe('draftSnippet', () => {
  test('collapses newlines and runs of whitespace into one line', () => {
    expect(draftSnippet('hello\n\n  world\t again')).toBe('hello world again')
  })

  test('keeps a short body whole', () => {
    expect(draftSnippet('short body')).toBe('short body')
  })

  test('truncates a long body with an ellipsis, within the cap', () => {
    const snippet = draftSnippet('x'.repeat(200), 50)
    expect(snippet.length).toBeLessThanOrEqual(50)
    expect(snippet.endsWith('…')).toBe(true)
  })

  test('returns an empty line for an empty body', () => {
    expect(draftSnippet('  \n ')).toBe('')
  })
})

describe('relativeDraftTime', () => {
  const now = new Date('2026-12-09T12:00:00.000Z')

  test('marks a just-saved draft', () => {
    expect(relativeDraftTime('2026-12-09T11:59:40.000Z', now)).toBe('just now')
  })

  test('counts minutes and hours', () => {
    expect(relativeDraftTime('2026-12-09T11:55:00.000Z', now)).toBe('5m ago')
    expect(relativeDraftTime('2026-12-09T09:00:00.000Z', now)).toBe('3h ago')
  })

  test('says yesterday and counts days up to a week', () => {
    expect(relativeDraftTime('2026-12-08T12:00:00.000Z', now)).toBe('yesterday')
    expect(relativeDraftTime('2026-12-05T12:00:00.000Z', now)).toBe('4d ago')
  })

  test('falls back to an absolute date after a week, same year', () => {
    expect(relativeDraftTime('2026-12-01T12:00:00.000Z', now)).toBe('Dec 1')
  })

  test('includes the year for an older draft', () => {
    expect(relativeDraftTime('2025-12-01T12:00:00.000Z', now)).toBe(
      'Dec 1, 2025',
    )
  })

  test('is empty for an unparsable date', () => {
    expect(relativeDraftTime('not a date', now)).toBe('')
  })
})

describe('draftsSubtitle', () => {
  test('singular for one draft', () => {
    expect(draftsSubtitle(1)).toBe(
      '1 unsent thread — saved automatically as you type',
    )
  })

  test('plural for several drafts', () => {
    expect(draftsSubtitle(3)).toBe(
      '3 unsent threads — saved automatically as you type',
    )
  })
})
