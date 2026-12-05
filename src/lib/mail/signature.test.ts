/**
 * Rich signatures: the small HTML subset a signature may carry, sanitised on
 * save and again on send. The dangerous cases are the point — a signature is
 * the user's own input, but it is still rendered in the recipient's client and
 * in this app's preview, so script, event handlers and `javascript:` URLs must
 * never survive.
 */

import { describe, expect, test } from 'bun:test'

import {
  hasSignatureMarkup,
  sanitizeSignatureForSave,
  sanitizeSignatureHtml,
  signatureToPlainText,
} from './signature.ts'

describe('hasSignatureMarkup', () => {
  test('plain text is not markup', () => {
    expect(hasSignatureMarkup('Kind regards,\nBram')).toBe(false)
    expect(hasSignatureMarkup('')).toBe(false)
    expect(hasSignatureMarkup(null)).toBe(false)
  })

  test('a tag is markup', () => {
    expect(hasSignatureMarkup('<b>Bram</b>')).toBe(true)
  })
})

describe('sanitizeSignatureHtml', () => {
  test('keeps the styling a signature needs: bold, cursive, colour, image', () => {
    const clean = sanitizeSignatureHtml(
      '<p><b>Kind regards,</b> <i><span style="color: #c0392b">Bram</span></i></p>' +
        '<img src="https://example.com/logo.png" alt="logo" width="80">',
    )

    expect(clean).toContain('<b>Kind regards,</b>')
    expect(clean).toContain('<i>')
    // sanitize-html normalises declarations to `property:value`.
    expect(clean).toContain('color:#c0392b')
    expect(clean).toContain('src="https://example.com/logo.png"')
  })

  test('drops script, event handlers and javascript: URLs', () => {
    const clean = sanitizeSignatureHtml(
      '<script>alert(1)</script><b onclick="alert(1)">Hi</b>' +
        '<a href="javascript:alert(1)">click</a>',
    )

    expect(clean).not.toContain('script')
    expect(clean).not.toContain('onclick')
    expect(clean).not.toContain('javascript:')
    expect(clean).toContain('<b>Hi</b>')
  })

  test('drops dangerous CSS declarations from style attributes', () => {
    const clean = sanitizeSignatureHtml(
      '<span style="color: red; background: url(javascript:alert(1))">Hi</span>',
    )

    expect(clean).toContain('color:red')
    expect(clean).not.toContain('javascript:')
  })

  test('drops non-http image sources — the send path attaches no inline images', () => {
    expect(sanitizeSignatureHtml('<img src="cid:logo">')).not.toContain('cid:')
    expect(
      sanitizeSignatureHtml('<img src="data:image/png;base64,AAAA">'),
    ).not.toContain('data:')
  })

  test('drops layout tags a signature has no use for', () => {
    const clean = sanitizeSignatureHtml('<table><tr><td>Hi</td></tr></table>')
    expect(clean).not.toContain('<table')
  })

  test('returns empty for input that is not markup at all', () => {
    expect(sanitizeSignatureHtml('')).toBe('')
    expect(sanitizeSignatureHtml(null)).toBe('')
  })
})

describe('signatureToPlainText', () => {
  test('plain text passes through unchanged', () => {
    expect(signatureToPlainText('Kind regards,\nBram')).toBe(
      'Kind regards,\nBram',
    )
  })

  test('markup is reduced to line breaks and text', () => {
    expect(
      signatureToPlainText('<p><b>Kind regards,</b></p><p>Bram &amp; co</p>'),
    ).toBe('Kind regards,\nBram & co')
  })
})

describe('sanitizeSignatureForSave', () => {
  test('trims plain text and keeps it plain', () => {
    expect(sanitizeSignatureForSave('  Kind regards, Bram  ')).toBe(
      'Kind regards, Bram',
    )
    expect(sanitizeSignatureForSave('   ')).toBeNull()
  })

  test('sanitises markup', () => {
    expect(sanitizeSignatureForSave('<b>Hi</b><script>x</script>')).toBe(
      '<b>Hi</b>',
    )
  })

  test('keeps the words when only dangerous markup was present', () => {
    expect(sanitizeSignatureForSave('<script>alert(1)</script>')).toBeNull()
    expect(sanitizeSignatureForSave('<b onclick="x()">Bram</b>')).toBe(
      '<b>Bram</b>',
    )
  })
})
