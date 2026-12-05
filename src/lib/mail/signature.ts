/**
 * Rich signatures.
 *
 * A signature is the user's own words, and the issue that added scheduling also
 * asked for signatures to be more than plain text: colour, bold, cursive, an
 * image. So the signature fields accept a small HTML subset, sanitised here
 * before it is stored and again before it is placed into an outgoing message —
 * the stored value is sanitised at save time, but the reply path also feeds
 * signatures detected in the user's own received mail through the same
 * composer, and those were never under the user's control.
 *
 * The allowlist is deliberately narrower than `sanitizeEmailHtml`'s: a
 * signature is short personal prose, not a newsletter, so tables, fonts and
 * layout blocks stay out. Inline `style` is limited to the declarations a
 * signature actually uses, via sanitize-html's `allowedStyles`, so
 * `background: url(javascript:…)` and friends are dropped by the sanitizer
 * itself rather than by a regex after the fact.
 */

import sanitizeHtml from 'sanitize-html'

import { SIGNATURE_HTML_LIMIT } from '#/lib/reply-style-limits.ts'

export { SIGNATURE_HTML_LIMIT }

const SIGNATURE_TAGS = [
  'p',
  'div',
  'br',
  'span',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'a',
  'img',
  'ul',
  'ol',
  'li',
]

const SIGNATURE_ATTRIBUTES: sanitizeHtml.IOptions['allowedAttributes'] = {
  '*': ['style'],
  a: ['href'],
  img: ['src', 'alt', 'width', 'height'],
}

/**
 * Colour values a signature may use: hex, rgb()/rgba(), or one of the CSS
 * named colours. The named-colour pattern is anchored so a value like
 * `url(javascript:…)` can never match the `color` property.
 */
const CSS_NAMED_COLOURS =
  'aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen'

const COLOR_VALUE = new RegExp(
  `^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\\(\\s*\\d+%?\\s*(?:,\\s*\\d+%?\\s*){2,3}\\)|${CSS_NAMED_COLOURS})$`,
  'i',
)

const SIGNATURE_STYLES: sanitizeHtml.IOptions['allowedStyles'] = {
  '*': {
    color: [COLOR_VALUE],
    'background-color': [COLOR_VALUE],
    'font-weight': [/^(?:bold|bolder|[1-9]00)$/i],
    'font-style': [/^(?:italic|normal)$/i],
    'text-decoration': [
      /^(?:underline|line-through|underline line-through|none)$/i,
    ],
    'text-align': [/^(?:left|right|center|justify)$/i],
  },
}

const SIGNATURE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: SIGNATURE_TAGS,
  allowedAttributes: SIGNATURE_ATTRIBUTES,
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  // Signature images are remote URLs only: the send path attaches no inline
  // images, so a `cid:` would render as a broken image in the recipient's
  // client. data: URIs would also bypass the size limit.
  allowedSchemesByTag: { img: ['http', 'https'] },
  allowedStyles: SIGNATURE_STYLES,
  nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'iframe'],
}

/** Any tag at all — the test for "this signature is rich, not plain text". */
const MARKUP = /<\/?[a-z][^>]*>/i

/** Does this signature carry markup rather than being plain text? */
export function hasSignatureMarkup(value: string | null | undefined): boolean {
  return Boolean(value && MARKUP.test(value))
}

/**
 * Reduce signature HTML to the safe subset above.
 *
 * Always returns a string — empty when nothing survives — so callers can fall
 * back to plain text when the result is blank.
 */
export function sanitizeSignatureHtml(html: string | null | undefined): string {
  if (!html || !html.trim()) return ''

  try {
    return sanitizeHtml(html, SIGNATURE_OPTIONS).trim()
  } catch {
    return ''
  }
}

/**
 * Normalise a signature coming from a form before it is stored.
 *
 * Plain text passes through trimmed; markup is sanitised to the safe subset.
 * When nothing survives sanitising (the "signature" was only a script tag),
 * the plain-text shadow is kept instead of dropping the user's words.
 */
export function sanitizeSignatureForSave(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return null
  if (!hasSignatureMarkup(trimmed)) return trimmed

  return sanitizeSignatureHtml(trimmed) || signatureToPlainText(trimmed) || null
}

/**
 * The plain-text form of a signature, for the `text/plain` part of an outgoing
 * message. Markup is reduced to line breaks and text; a signature without
 * markup is returned unchanged.
 */
export function signatureToPlainText(value: string | null | undefined): string {
  if (!value) return ''
  if (!hasSignatureMarkup(value)) return value

  return (
    value
      // Code elements lose their contents, not just their tags.
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}
