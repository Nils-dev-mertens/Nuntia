import { describe, expect, test } from 'bun:test'

import { isConnectionLossError } from './errors.ts'

describe('isConnectionLossError', () => {
  test('recognises fetch and network failures', () => {
    expect(isConnectionLossError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isConnectionLossError(new Error('fetch failed'))).toBe(true)
    expect(
      isConnectionLossError(
        new Error('NetworkError when attempting to fetch resource.'),
      ),
    ).toBe(true)
  })

  test('recognises backend and database failures', () => {
    expect(
      isConnectionLossError(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
    ).toBe(true)
    expect(
      isConnectionLossError(new Error('SQLITE_BUSY: database is locked')),
    ).toBe(true)
    expect(isConnectionLossError(new Error('503 Service Unavailable'))).toBe(
      true,
    )
    expect(isConnectionLossError(new Error('Bad Gateway'))).toBe(true)
  })

  test('does not flag ordinary errors', () => {
    expect(
      isConnectionLossError(new Error('That form no longer exists.')),
    ).toBe(false)
    expect(isConnectionLossError(new Error('You are not signed in.'))).toBe(
      false,
    )
    expect(isConnectionLossError('nope')).toBe(false)
    expect(isConnectionLossError(null)).toBe(false)
  })
})
