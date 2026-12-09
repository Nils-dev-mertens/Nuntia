/**
 * Mail parsing layer.
 *
 * Import from here rather than the individual modules — the split between
 * parse/strip/compose is an implementation detail.
 */

export type {
  CleanedMessage,
  MailPart,
  ParsedMessage,
  StripOptions,
} from './types.ts'

export {
  cleanBody,
  findQuoteStart,
  stripCidPlaceholders,
  stripGreeting,
  stripInvisibleCharacters,
  stripQuotedText,
  stripSignature,
} from './strip.ts'

export {
  extractHtmlBody,
  hasQuotedHtml,
  htmlToPlainText,
  stripHtmlGreeting,
  stripHtmlSignature,
  stripQuotedHtml,
} from './html.ts'

// Dependency-free, so importing it does not pull the parser into a client bundle.
export { isRichHtml } from './rich.ts'

export { sanitizeEmailHtml } from './sanitize.ts'

export {
  hasSignatureMarkup,
  sanitizeSignatureForSave,
  sanitizeSignatureHtml,
  SIGNATURE_HTML_LIMIT,
  signatureToPlainText,
} from './signature.ts'

export {
  hasInlineImage,
  parseRawMessage,
  selectAttachments,
  selectBodyPart,
} from './parse.ts'

export {
  applyGreetingName,
  buildMimeMessage,
  composeNewMessage,
  composeReply,
  encodeQuotedPrintable,
  GREETING_NAME_TOKEN,
} from './compose.ts'

export type { ComposeInput, MimeAttachment } from './compose.ts'

// Address-list handling: pure, so the composer imports it without the parser.
export {
  formatRecipient,
  nameFromAddress,
  parseRecipient,
  recipientDisplayName,
  splitAddressList,
} from './address.ts'

export type { RecipientAddress } from './address.ts'
