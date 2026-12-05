/**
 * Limits for the named greeting/signature pairs.
 *
 * Kept separate from `reply-styles.ts` on purpose: the settings form renders
 * these as `maxLength`, so importing them from the store would drag
 * `node:crypto` and the database into the client bundle.
 */
export const REPLY_STYLE_LIMITS = {
  name: 60,
  greeting: 200,
  /**
   * Signatures may carry a small HTML subset (colour, bold, image), so the
   * limit is on the markup, not the visible words — 1000 characters of text
   * is roughly 700 of markup.
   */
  signature: 4000,
} as const

/** The same ceiling, named for the signature sanitiser's own check. */
export const SIGNATURE_HTML_LIMIT = REPLY_STYLE_LIMITS.signature
