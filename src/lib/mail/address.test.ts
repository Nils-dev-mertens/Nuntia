/**
 * Address-list parsing and formatting.
 *
 * Pure functions, so no database and no preload are involved: the same entries
 * the composer splits and formats are the ones the server parses before a
 * send, and these tests pin the round trip between them.
 */

import { describe, expect, test } from 'bun:test'

import {
  formatRecipient,
  nameFromAddress,
  parseRecipient,
  recipientDisplayName,
  splitAddressList,
  stripControlChars,
} from './address.ts'

describe('stripControlChars', () => {
  test('removes C0 controls and DEL, keeps printable text', () => {
    expect(stripControlChars('a\x00b\x1fc\x7fd\ne\rf')).toBe('abcdef')
    expect(stripControlChars('José <ok>')).toBe('José <ok>')
    expect(stripControlChars('')).toBe('')
  })
})

describe('splitAddressList', () => {
  test('splits on commas and semicolons and trims', () => {
    expect(splitAddressList('a@b.c, d@e.f; g@h.i ')).toEqual([
      'a@b.c',
      'd@e.f',
      'g@h.i',
    ])
  })

  test('does not split inside angle brackets or quotes', () => {
    expect(splitAddressList('Doe, John <j@x.com>, a@b.c')).toEqual([
      'Doe, John <j@x.com>',
      'a@b.c',
    ])
    expect(splitAddressList('"Last, First" <a@b.c>, c@d.e')).toEqual([
      '"Last, First" <a@b.c>',
      'c@d.e',
    ])
  })

  test('keeps an unfinished trailing entry as one piece', () => {
    expect(splitAddressList('a@b.c, Doe, John <j@x')).toEqual([
      'a@b.c',
      'Doe, John <j@x',
    ])
  })

  test('drops empty pieces', () => {
    expect(splitAddressList(' , a@b.c,, ')).toEqual(['a@b.c'])
  })
})

describe('parseRecipient', () => {
  test('accepts a bare email', () => {
    expect(parseRecipient('a@b.c')).toEqual({ email: 'a@b.c', name: null })
    expect(parseRecipient('  A@B.C  ')).toEqual({ email: 'A@B.C', name: null })
  })

  test('accepts `Name <email>`', () => {
    expect(parseRecipient('Alice <a@b.c>')).toEqual({
      email: 'a@b.c',
      name: 'Alice',
    })
    expect(parseRecipient('<a@b.c>')).toEqual({ email: 'a@b.c', name: null })
  })

  test('accepts a quoted name containing a comma', () => {
    expect(parseRecipient('"Last, First" <a@b.c>')).toEqual({
      email: 'a@b.c',
      name: 'Last, First',
    })
  })

  test('unescapes quotes and backslashes in a quoted name', () => {
    expect(parseRecipient('"He said \\"hi\\"" <a@b.c>')).toEqual({
      email: 'a@b.c',
      name: 'He said "hi"',
    })
    expect(parseRecipient('"back\\\\slash" <a@b.c>')).toEqual({
      email: 'a@b.c',
      name: 'back\\slash',
    })
  })

  test('returns null for junk', () => {
    expect(parseRecipient('')).toBeNull()
    expect(parseRecipient('not-an-address')).toBeNull()
    expect(parseRecipient('a@b')).toBeNull()
    expect(parseRecipient('Alice <not-an-address>')).toBeNull()
    expect(parseRecipient('Alice <>')).toBeNull()
    expect(parseRecipient('Alice <a@b.c')).toBeNull()
    expect(parseRecipient('a>b <c@d.e>')).toBeNull()
  })

  test('refuses an address over 254 characters', () => {
    const long = `${'x'.repeat(250)}@example.com`
    expect(long.length).toBeGreaterThan(254)
    expect(parseRecipient(long)).toBeNull()
    expect(parseRecipient(`${'x'.repeat(240)}@example.com`)).not.toBeNull()
  })

  test('returns null for a name carrying a control character', () => {
    // A newline in the name would let one entry smuggle a `Bcc:` header of
    // its own into the MIME headers.
    expect(parseRecipient('Evil\nBcc: x <a@b.io>')).toBeNull()
    expect(parseRecipient('Evil\r\nBcc: x <a@b.io>')).toBeNull()
    expect(parseRecipient('Evil\tBcc: x <a@b.io>')).toBeNull()
    expect(parseRecipient('Evil\x00 <a@b.io>')).toBeNull()
    expect(parseRecipient('Evil\x7f <a@b.io>')).toBeNull()
    expect(parseRecipient('"Evil\nBcc: x" <a@b.io>')).toBeNull()
  })
})

describe('formatRecipient', () => {
  test('formats a bare address when there is no name', () => {
    expect(formatRecipient({ email: 'a@b.c', name: null })).toBe('a@b.c')
    expect(formatRecipient({ email: 'a@b.c', name: '  ' })).toBe('a@b.c')
  })

  test('formats `Name <email>` for a plain name', () => {
    expect(formatRecipient({ email: 'a@b.c', name: 'Alice' })).toBe(
      'Alice <a@b.c>',
    )
  })

  test('quotes and escapes a name with specials', () => {
    expect(formatRecipient({ email: 'a@b.c', name: 'Last, First' })).toBe(
      '"Last, First" <a@b.c>',
    )
    expect(formatRecipient({ email: 'a@b.c', name: 'He said "hi"' })).toBe(
      '"He said \\"hi\\"" <a@b.c>',
    )
    expect(formatRecipient({ email: 'a@b.c', name: 'a<b>' })).toBe(
      '"a<b>" <a@b.c>',
    )
    expect(formatRecipient({ email: 'a@b.c', name: 'back\\slash' })).toBe(
      '"back\\\\slash" <a@b.c>',
    )
  })

  test('strips control characters from the name before quoting', () => {
    const formatted = formatRecipient({
      email: 'a@b.io',
      name: 'Evil\nBcc: x',
    })
    // eslint-disable-next-line no-control-regex
    expect(formatted).not.toMatch(/[\x00-\x1f\x7f]/)
    expect(formatted).toBe('EvilBcc: x <a@b.io>')
    expect(
      formatRecipient({ email: 'a@b.io', name: 'A\r\nB\t\x00C\x7f' }),
    ).toBe('ABC <a@b.io>')
  })

  test('round-trips through parseRecipient', () => {
    const entries = [
      { email: 'a@b.c', name: null },
      { email: 'a@b.c', name: 'Alice' },
      { email: 'a@b.c', name: 'Last, First' },
      { email: 'a@b.c', name: 'He said "hi"' },
      { email: 'a@b.c', name: 'back\\slash' },
      { email: 'a@b.c', name: 'José' },
    ]
    for (const entry of entries) {
      expect(parseRecipient(formatRecipient(entry))).toEqual(entry)
    }
  })
})

describe('recipientDisplayName', () => {
  test('prefers the stored name', () => {
    expect(recipientDisplayName('a@b.c', 'Alice')).toBe('Alice')
    expect(recipientDisplayName('a@b.c', '  Alice  ')).toBe('Alice')
  })

  test('shows the full address for a service desk, never its local part', () => {
    expect(recipientDisplayName('info@example.com')).toBe('info@example.com')
    expect(recipientDisplayName('Support@Example.com')).toBe(
      'Support@Example.com',
    )
    expect(recipientDisplayName('noreply@example.com', '')).toBe(
      'noreply@example.com',
    )
  })

  test('falls back to the name read from the local part', () => {
    expect(recipientDisplayName('bob.stevens@example.com')).toBe('bob stevens')
    expect(recipientDisplayName('jane@example.com', null)).toBe('jane')
  })

  test('a person at a support company is not a desk', () => {
    expect(recipientDisplayName('jane@support.example')).toBe(
      nameFromAddress('jane@support.example'),
    )
  })
})
