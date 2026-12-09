/**
 * Compose a new message.
 *
 * The counterpart of the reply box: no thread to quote, but the same
 * restoration. The user types only what they want to say — the greeting and
 * signature are added on send, from the same profile a reply would use, and the
 * panel under the body says exactly what they will be so nothing arrives
 * unannounced. The two things this shares with replies are the attachment limits
 * and the From picker, because those are properties of the mailbox rather than of
 * a thread.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'

import { RecipientField } from '#/components/recipient-field.tsx'
import type { RecipientSuggestion } from '#/components/recipient-field.tsx'
import { normaliseContactEmail } from '#/lib/contacts/matching.ts'
import type { RecipientAddress } from '#/lib/mail/address.ts'
import {
  formatRecipient,
  parseRecipient,
  recipientDisplayName,
  splitAddressList,
} from '#/lib/mail/address.ts'
import { cn, encodeFileBytes } from '#/lib/utils'

export type ComposeAccount = { id: string; email: string }

export type ComposeStyle = {
  greeting: string | null
  signature: string | null
  /** Sanitised HTML of a rich signature, for the preview to render. */
  signatureHtml: string | null
}

type Attachment = {
  filename: string
  contentType: string
  /** Standard base64. */
  data: string
}

export type ComposeInput = {
  accountId: string
  /**
   * Recipient entries as typed: bare addresses or `Name <address>`. Kept as
   * strings so concepts and scheduled sends store them unchanged.
   */
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments: Attachment[]
  /**
   * Details the user entered in the new-contact card for recipients they had
   * not written to before. Sent along so the server can store them with the
   * contact; not part of the stored concepts.
   */
  contactDetails?: ContactDetails[]
}

/** One new-contact card's optional fields, keyed by the recipient's address. */
export type ContactDetails = {
  email: string
  roleCompany?: string
  context?: string
}

/** An unsent new thread saved as a concept, resumable from the composer. */
export type ConceptDraft = {
  id: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  attachments: Attachment[]
  /** Serialised date; a Date when produced in-process, a string over the wire. */
  updatedAt: string | Date
}

/** A message scheduled to send later. */
export type ScheduledSend = {
  id: string
  accountId: string
  subject: string
  body: string
  /** Serialised date; a Date when produced in-process, a string over the wire. */
  sendAt: string | Date
  status: 'pending' | 'sent' | 'cancelled' | 'failed'
  error: string | null
  threadId: string | null
}

/**
 * Split a header field on commas/semicolons — but not inside `<...>` or a
 * quoted name, so a pasted `Doe, John <j@x>` stays one entry.
 */
function addressesOf(value: string): string[] {
  return splitAddressList(value)
}

/** The editable fields of one new-contact card. */
type ContactForm = { name: string; roleCompany: string; context: string }

/** How long to wait after typing before asking what will be added. */
const STYLE_PREVIEW_DEBOUNCE_MS = 400

/** How long to wait after typing before the draft is saved as a concept. */
const CONCEPT_AUTOSAVE_DEBOUNCE_MS = 1500

export function Compose({
  accounts,
  suggestions,
  submit,
  loadStyle,
  embedded = false,
  concepts = [],
  scheduled = [],
  initialTo = '',
  initialAccountId,
  onSaveConcept,
  onDeleteConcept,
  onSchedule,
  onCancelScheduled,
}: {
  accounts: ComposeAccount[]
  /** Addresses from the user's own mail, newest first. */
  suggestions: RecipientSuggestion[]
  /** Runs on the server and reports a message to show, or the thread created. */
  submit: (input: ComposeInput) => Promise<{
    error: string | null
    threadId: string | null
  }>
  /** The greeting and signature the server would add for these recipients. */
  loadStyle: (input: {
    accountId: string
    recipients: string[]
  }) => Promise<ComposeStyle>
  /** Inside the inbox window: no page frame, no second "New message" title. */
  embedded?: boolean
  /** Saved concepts (unsent new threads), newest first. */
  concepts?: ConceptDraft[]
  /** Scheduled sends, pending first. */
  scheduled?: ScheduledSend[]
  /**
   * A recipient entry the To field starts with (`/compose?to=a@b.com`, from
   * the contact page's Message button). Only the page route passes one.
   */
  initialTo?: string
  /**
   * The mailbox to start on (`/compose?account=<id>`, from the drafts page's
   * rows). Unknown ids fall back to the first account; the resume effect then
   * restores that mailbox's concept. Only the page route passes one.
   */
  initialAccountId?: string
  /** Auto-save the in-progress thread as a concept. */
  onSaveConcept?: (
    input: ComposeInput,
  ) => Promise<{ error: string | null; concept: ConceptDraft | null }>
  /** Discard the concept for a mailbox (after sending or scheduling). */
  onDeleteConcept?: (accountId: string) => Promise<{ error: string | null }>
  /** Schedule the message to send at a later time instead of sending now. */
  onSchedule?: (
    input: ComposeInput & { sendAt: number },
  ) => Promise<{ error: string | null; scheduled: ScheduledSend | null }>
  /** Cancel a pending scheduled send. */
  onCancelScheduled?: (
    id: string,
  ) => Promise<{ error: string | null; cancelled: boolean }>
}) {
  const [accountId, setAccountId] = useState(
    accounts.some((account) => account.id === initialAccountId)
      ? initialAccountId!
      : accounts[0]?.id ?? '',
  )
  const [to, setTo] = useState(initialTo)
  const [cc, setCc] = useState('')
  const [bcc, setBcc] = useState('')
  const [showCc, setShowCc] = useState(false)
  const [showBcc, setShowBcc] = useState(false)
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [readingFiles, setReadingFiles] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [style, setStyle] = useState<ComposeStyle>({
    greeting: null,
    signature: null,
    signatureHtml: null,
  })
  // Send-later: null means the plain Send button is used.
  const [sendAt, setSendAt] = useState('')
  const [showSendAt, setShowSendAt] = useState(false)
  const [conceptSavedAt, setConceptSavedAt] = useState<Date | null>(null)
  const [panel, setPanel] = useState<'concepts' | 'scheduled' | null>(null)
  // New-contact cards, keyed by normalised address: what the user typed over
  // the prefilled name, plus the optional company/role and context.
  const [contactForms, setContactForms] = useState<
    Record<string, ContactForm>
  >({})

  const filePicker = useRef<HTMLInputElement>(null)

  // Resume the unsent concept for the starting mailbox: a new thread with a
  // body that was never sent comes back exactly as it was left. Only on mount,
  // and only when the composer is still empty — never over what the user typed.
  const resumedRef = useRef(false)
  useEffect(() => {
    if (resumedRef.current || !concepts.length) return
    const concept = concepts.find((entry) => entry.accountId === accountId)
    if (!concept) return
    resumedRef.current = true
    setAccountId(concept.accountId)
    setTo(concept.to.join(', '))
    setCc(concept.cc.join(', '))
    setBcc(concept.bcc.join(', '))
    if (concept.cc.length > 0) setShowCc(true)
    if (concept.bcc.length > 0) setShowBcc(true)
    setSubject(concept.subject)
    setBody(concept.body)
    setAttachments(concept.attachments)
  }, [accountId, concepts])

  // Held in a ref so the preview effect keys off the recipient alone: the prop is
  // a fresh closure on every parent render, and re-running the request on each of
  // those would be a pointless round trip per keystroke elsewhere on the page.
  const loadStyleRef = useRef(loadStyle)
  loadStyleRef.current = loadStyle

  const recipients = useMemo(() => addressesOf(to), [to])
  const ccRecipients = useMemo(() => addressesOf(cc), [cc])
  const bccRecipients = useMemo(() => addressesOf(bcc), [bcc])

  // A To entry is "unknown" when no known contact carries its address and the
  // text does not name it already (`Name <address>`); those get a new-contact
  // card so the first thread starts with a name and context.
  const suggestionEmails = useMemo(
    () => new Set(suggestions.map((s) => normaliseContactEmail(s.email))),
    [suggestions],
  )
  const unknownRecipients = useMemo(() => {
    const seen = new Set<string>()
    const out: RecipientAddress[] = []
    for (const entry of recipients) {
      const parsed = parseRecipient(entry)
      if (!parsed || parsed.name) continue
      const key = normaliseContactEmail(parsed.email)
      if (!key || suggestionEmails.has(key) || seen.has(key)) continue
      seen.add(key)
      out.push(parsed)
    }
    return out
  }, [recipients, suggestionEmails])

  /** The card's current values, prefilled with the best-known display name. */
  function formFor(recipient: RecipientAddress): ContactForm {
    const key = normaliseContactEmail(recipient.email)
    const stored = key in contactForms ? contactForms[key] : undefined
    return (
      stored ?? {
        name: recipientDisplayName(recipient.email),
        roleCompany: '',
        context: '',
      }
    )
  }

  function updateForm(email: string, patch: Partial<ContactForm>) {
    const key = normaliseContactEmail(email)
    setContactForms((current) => {
      const stored = key in current ? current[key] : undefined
      return {
        ...current,
        [key]: {
          name: recipientDisplayName(key),
          roleCompany: '',
          context: '',
          ...stored,
          ...patch,
        },
      }
    })
  }
  // The greeting addresses everyone who receives the message, not only the To
  // field; otherwise a Cc'd second person is missing from "Hi Alice, Bob,".
  const greetedRecipients = useMemo(() => {
    const seen = new Set<string>()
    return [...recipients, ...ccRecipients, ...bccRecipients].filter(
      (email) => {
        const key = email.trim().toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      },
    )
  }, [recipients, ccRecipients, bccRecipients])

  useEffect(() => {
    if (!accountId) return

    let cancelled = false
    const timer = setTimeout(() => {
      void loadStyleRef
        .current({ accountId, recipients: greetedRecipients })
        .then((result) => {
          if (!cancelled) setStyle(result)
        })
        .catch(() => {})
    }, STYLE_PREVIEW_DEBOUNCE_MS)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [accountId, greetedRecipients])

  // Auto-save: a new thread with a body that is not sent becomes a concept.
  // Held in refs so the debounce keys off the content alone, not the prop
  // closures that change on every parent render.
  const saveConceptRef = useRef(onSaveConcept)
  saveConceptRef.current = onSaveConcept

  useEffect(() => {
    if (!saveConceptRef.current || !body.trim()) return

    const timer = setTimeout(() => {
      void saveConceptRef.current!({
        accountId,
        to: addressesOf(to),
        cc: addressesOf(cc),
        bcc: addressesOf(bcc),
        subject: subject.trim(),
        body,
        attachments,
      })
        .then((result) => {
          if (!result.error) setConceptSavedAt(new Date())
        })
        .catch(() => {})
    }, CONCEPT_AUTOSAVE_DEBOUNCE_MS)

    return () => clearTimeout(timer)
  }, [accountId, to, cc, bcc, subject, body, attachments])

  const inputClass =
    'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground'

  async function addFiles(files: FileList | null) {
    if (!files || files.length === 0) return

    setError(null)
    setReadingFiles(true)
    try {
      const selected = Array.from(files)
      if (attachments.length + selected.length > 10) {
        setError('Attach no more than 10 files per message.')
        return
      }

      const currentBytes = attachments.reduce(
        (total, file) => total + Math.floor((file.data.length * 3) / 4),
        0,
      )
      const added: Attachment[] = []
      let totalBytes = currentBytes

      for (const file of selected) {
        if (file.size === 0) {
          setError(`${file.name} is empty and cannot be attached.`)
          return
        }
        if (file.size > 25 * 1024 * 1024) {
          setError(`${file.name} exceeds the 25 MB per-file limit.`)
          return
        }
        totalBytes += file.size
        if (totalBytes > 18 * 1024 * 1024) {
          setError('Attachments must total 18 MB or less.')
          return
        }

        const bytes = new Uint8Array(await file.arrayBuffer())
        added.push({
          filename: file.name,
          contentType: file.type || 'application/octet-stream',
          data: encodeFileBytes(bytes),
        })
      }

      setAttachments((current) => [...current, ...added])
    } catch {
      setError('Could not read the selected attachment.')
    } finally {
      setReadingFiles(false)
      if (filePicker.current) filePicker.current.value = ''
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    // A name the user set or edited in a new-contact card is committed into the
    // entry as `Name <address>`; an untouched prefill stays a bare address, so
    // a service address never goes out as `info@example.com <info@example.com>`.
    const toAddresses = addressesOf(to).map((entry) => {
      const parsed = parseRecipient(entry)
      if (!parsed || parsed.name) return entry
      const key = normaliseContactEmail(parsed.email)
      const form = key in contactForms ? contactForms[key] : undefined
      if (!form) return entry
      const name = form.name.trim()
      if (!name || name === recipientDisplayName(parsed.email)) return entry
      return formatRecipient({ email: parsed.email, name })
    })
    const ccAddresses = addressesOf(cc)
    const bccAddresses = addressesOf(bcc)

    if (
      toAddresses.length === 0 &&
      ccAddresses.length === 0 &&
      bccAddresses.length === 0
    ) {
      setError('Add at least one recipient.')
      return
    }
    if (!subject.trim()) {
      setError('Give the message a subject.')
      return
    }
    if (!body.trim() && attachments.length === 0) {
      setError('Write something, or attach a file.')
      return
    }

    const contactDetails: ContactDetails[] = unknownRecipients.flatMap(
      (recipient) => {
        const key = normaliseContactEmail(recipient.email)
        const form = key in contactForms ? contactForms[key] : undefined
        if (!form) return []
        const roleCompany = form.roleCompany.trim()
        const context = form.context.trim()
        if (!roleCompany && !context) return []
        return [{ email: recipient.email, roleCompany, context }]
      },
    )

    const input: ComposeInput = {
      accountId,
      to: toAddresses,
      cc: ccAddresses,
      bcc: bccAddresses,
      subject: subject.trim(),
      body,
      attachments,
      contactDetails,
    }

    // "Send later": the message is scheduled instead of sent, and the concept
    // is cleared because the thread is no longer unsent.
    if (sendAt) {
      const when = new Date(sendAt).getTime()
      if (!Number.isFinite(when) || when <= Date.now()) {
        setError('Pick a time in the future.')
        return
      }
      if (!onSchedule) {
        setError('Scheduling is not available right now.')
        return
      }

      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        const result = await onSchedule({ ...input, sendAt: when })
        setError(result.error)
        if (!result.error && result.scheduled) {
          setNotice(
            `Scheduled for ${new Date(result.scheduled.sendAt).toLocaleString()}.`,
          )
          setTo('')
          setCc('')
          setBcc('')
          setSubject('')
          setBody('')
          setAttachments([])
          setSendAt('')
          setConceptSavedAt(null)
          void onDeleteConcept?.(accountId)
        }
      } catch {
        setError('Could not reach the server. Try again.')
      } finally {
        setBusy(false)
      }
      return
    }

    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await submit(input)
      setError(result.error)
      if (!result.error) {
        // Sent: the unsent concept for this mailbox is done.
        void onDeleteConcept?.(accountId)
      }
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const addsSomething = Boolean(style.greeting || style.signature)

  return (
    <div
      className={
        embedded
          ? 'flex flex-col p-4'
          : 'mx-auto flex min-h-screen max-w-2xl flex-col p-8'
      }
    >
      {embedded ? null : (
        <header className="flex items-baseline justify-between gap-4">
          <h1 className="text-2xl font-bold">New message</h1>
          <a
            href="/"
            className="text-xs font-medium text-primary hover:underline"
          >
            ← Back to inbox
          </a>
        </header>
      )}

      {(concepts.length > 0 || scheduled.length > 0) &&
      (onSaveConcept || onSchedule) ? (
        <div
          className={
            embedded ? 'relative flex gap-2 pb-1' : 'relative mt-4 flex gap-2'
          }
        >
          <button
            type="button"
            onClick={() =>
              setPanel((current) =>
                current === 'concepts' ? null : 'concepts',
              )
            }
            className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            Concepts ({concepts.length})
          </button>
          <button
            type="button"
            onClick={() =>
              setPanel((current) =>
                current === 'scheduled' ? null : 'scheduled',
              )
            }
            className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            Scheduled ({scheduled.filter((s) => s.status === 'pending').length})
          </button>

          {panel === 'concepts' ? (
            <div className="absolute left-0 top-full z-10 mt-1 w-72 rounded-md border border-border bg-card p-2 shadow-lg">
              {concepts.length === 0 ? (
                <p className="px-1 py-1 text-xs text-muted-foreground">
                  No concepts yet — an unsent new thread is saved here
                  automatically.
                </p>
              ) : (
                <ul className="space-y-1">
                  {concepts.map((concept) => (
                    <li
                      key={concept.id}
                      className="flex items-center justify-between gap-2 rounded px-1 py-1 hover:bg-muted/50"
                    >
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onClick={() => {
                          setAccountId(concept.accountId)
                          setTo(concept.to.join(', '))
                          setCc(concept.cc.join(', '))
                          setBcc(concept.bcc.join(', '))
                          if (concept.cc.length > 0) setShowCc(true)
                          if (concept.bcc.length > 0) setShowBcc(true)
                          setSubject(concept.subject)
                          setBody(concept.body)
                          setAttachments(concept.attachments)
                          setPanel(null)
                          setNotice('Concept restored.')
                        }}
                      >
                        <span className="block truncate text-xs font-medium text-foreground">
                          {concept.subject || 'No subject'}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {concept.accountId} ·{' '}
                          {new Date(concept.updatedAt).toLocaleString()}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="Delete concept"
                        disabled={busy}
                        onClick={() =>
                          void onDeleteConcept?.(concept.accountId)
                        }
                        className="text-muted-foreground hover:text-destructive"
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {panel === 'scheduled' ? (
            <div className="absolute left-0 top-full z-10 mt-1 w-80 rounded-md border border-border bg-card p-2 shadow-lg">
              {scheduled.length === 0 ? (
                <p className="px-1 py-1 text-xs text-muted-foreground">
                  Nothing scheduled — use “Send later” below the message.
                </p>
              ) : (
                <ul className="space-y-1">
                  {scheduled.map((entry) => (
                    <li
                      key={entry.id}
                      className="flex items-center justify-between gap-2 rounded px-1 py-1 hover:bg-muted/50"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-foreground">
                          {entry.subject || 'No subject'}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {entry.status === 'pending'
                            ? `Sends ${new Date(entry.sendAt).toLocaleString()}`
                            : entry.status === 'failed'
                              ? `Failed: ${entry.error ?? 'unknown error'}`
                              : entry.status}
                        </span>
                      </span>
                      {entry.status === 'pending' && onCancelScheduled ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void onCancelScheduled(entry.id)}
                          className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-destructive"
                        >
                          Cancel
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      <form
        onSubmit={(event) => void onSubmit(event)}
        className={embedded ? 'space-y-2' : 'mt-6 space-y-2'}
      >
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="w-12 shrink-0">From</span>
          {accounts.length > 1 ? (
            <select
              value={accountId}
              disabled={busy}
              onChange={(event) => setAccountId(event.target.value)}
              className={cn(inputClass, 'max-w-xs')}
            >
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.email}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-foreground">{accounts[0]?.email ?? '—'}</span>
          )}
        </div>

        <RecipientField
          label="To"
          value={to}
          onChange={setTo}
          suggestions={suggestions}
          disabled={busy}
          required
          autoComplete="off"
          placeholder="Start typing a name or address"
          className={inputClass}
        />

        {unknownRecipients.length > 0 ? (
          <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 pl-14">
            <div>
              <p className="text-xs font-medium text-foreground">
                New contact details
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                Save info about this new email so the first thread starts with
                context.
              </p>
            </div>
            {unknownRecipients.map((recipient) => {
              const key = normaliseContactEmail(recipient.email)
              const form = formFor(recipient)
              return (
                <div
                  key={key}
                  className="space-y-1.5 rounded-md border border-border bg-card p-2"
                >
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="w-24 shrink-0">CONTACT NAME</span>
                    <input
                      value={form.name}
                      disabled={busy}
                      autoComplete="off"
                      onChange={(event) =>
                        updateForm(recipient.email, {
                          name: event.target.value,
                        })
                      }
                      className={inputClass}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="w-24 shrink-0">EMAIL</span>
                    <input
                      value={recipient.email}
                      readOnly
                      disabled
                      className={cn(inputClass, 'text-muted-foreground')}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="w-24 shrink-0">COMPANY / ROLE</span>
                    <input
                      value={form.roleCompany}
                      disabled={busy}
                      autoComplete="off"
                      placeholder="Optional"
                      onChange={(event) =>
                        updateForm(recipient.email, {
                          roleCompany: event.target.value,
                        })
                      }
                      className={inputClass}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="w-24 shrink-0">CONTEXT</span>
                    <input
                      value={form.context}
                      disabled={busy}
                      autoComplete="off"
                      placeholder="Optional"
                      onChange={(event) =>
                        updateForm(recipient.email, {
                          context: event.target.value,
                        })
                      }
                      className={inputClass}
                    />
                  </label>
                </div>
              )
            })}
          </div>
        ) : null}

        <div className="flex items-center gap-3 pl-14 text-xs text-muted-foreground">
          {showCc ? null : (
            <button
              type="button"
              onClick={() => setShowCc(true)}
              className="hover:text-foreground"
            >
              Add Cc
            </button>
          )}
          {showBcc ? null : (
            <button
              type="button"
              onClick={() => setShowBcc(true)}
              className="hover:text-foreground"
            >
              Add Bcc
            </button>
          )}
        </div>

        {showCc ? (
          <RecipientField
            label="Cc"
            value={cc}
            onChange={setCc}
            suggestions={suggestions}
            disabled={busy}
            autoComplete="off"
            className={inputClass}
          />
        ) : null}

        {showBcc ? (
          <RecipientField
            label="Bcc"
            value={bcc}
            onChange={setBcc}
            suggestions={suggestions}
            disabled={busy}
            autoComplete="off"
            className={inputClass}
          />
        ) : null}

        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="w-12 shrink-0">Subject</span>
          <input
            required
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            disabled={busy}
            maxLength={300}
            autoComplete="off"
            className={inputClass}
          />
        </label>

        {/*
         * Not `required`: an attachment-only message is allowed below, and the
         * browser's own validation would have blocked that send before the
         * check could run.
         */}
        <textarea
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            // An IME uses Enter to accept a candidate; that must not send.
            if (event.nativeEvent.isComposing) return
            // Ctrl/Cmd+Enter sends; a plain Enter must stay a newline here.
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}
          disabled={busy}
          rows={10}
          placeholder="Write your message…"
          className="mt-3 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-foreground/30"
        />

        {addsSomething ? (
          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              Added automatically when you send
            </p>
            {style.greeting ? (
              <p className="mt-1 whitespace-pre-wrap">{style.greeting}</p>
            ) : null}
            <p className="mt-1 italic">…your message…</p>
            {style.signatureHtml ? (
              <div
                className="mt-1 [&_p]:my-0.5"
                dangerouslySetInnerHTML={{ __html: style.signatureHtml }}
              />
            ) : style.signature ? (
              <p className="mt-1 whitespace-pre-wrap">{style.signature}</p>
            ) : null}
            <p className="mt-2">
              Taken from this sender&rsquo;s saved reply style, your account
              default, or how you signed your last message. Change them in
              Settings.
            </p>
          </div>
        ) : null}

        {attachments.length > 0 ? (
          <ul className="flex flex-wrap gap-2" aria-label="Attachments to send">
            {attachments.map((attachment, index) => (
              <li
                key={`${attachment.filename}-${index}`}
                className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs"
              >
                <span className="max-w-56 truncate">{attachment.filename}</span>
                <button
                  type="button"
                  aria-label={`Remove ${attachment.filename}`}
                  disabled={busy}
                  onClick={() =>
                    setAttachments((current) =>
                      current.filter((_, i) => i !== index),
                    )
                  }
                  className="text-muted-foreground hover:text-foreground"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <input
          ref={filePicker}
          type="file"
          multiple
          className="hidden"
          aria-label="Choose attachments"
          onChange={(event) => void addFiles(event.target.files)}
        />

        {error ? (
          <p
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </p>
        ) : null}

        {notice ? (
          <p
            role="status"
            className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
          >
            {notice}
          </p>
        ) : null}

        {showSendAt && onSchedule ? (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="w-12 shrink-0">Send at</span>
            <input
              type="datetime-local"
              value={sendAt}
              disabled={busy}
              min={new Date(Date.now() + 60_000).toISOString().slice(0, 16)}
              onChange={(event) => setSendAt(event.target.value)}
              className={inputClass}
            />
            {sendAt ? (
              <button
                type="button"
                onClick={() => setSendAt('')}
                className="hover:text-foreground"
              >
                Clear
              </button>
            ) : null}
          </label>
        ) : null}

        <div className="flex items-center justify-between pt-2">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => filePicker.current?.click()}
              disabled={busy || readingFiles || attachments.length >= 10}
              className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              {readingFiles ? 'Adding…' : 'Attach files'}
            </button>
            {onSchedule ? (
              <button
                type="button"
                onClick={() => {
                  setShowSendAt((current) => !current)
                  setSendAt('')
                }}
                disabled={busy}
                className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                {sendAt ? 'Sending later…' : 'Send later'}
              </button>
            ) : null}
            <span className="text-xs text-muted-foreground">
              {conceptSavedAt
                ? `Concept saved ${conceptSavedAt.toLocaleTimeString()}`
                : 'Ctrl+Enter to send'}
            </span>
          </div>
          <button
            type="submit"
            disabled={busy || readingFiles}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy
              ? sendAt
                ? 'Scheduling…'
                : 'Sending…'
              : sendAt
                ? 'Schedule'
                : 'Send'}
          </button>
        </div>
      </form>
    </div>
  )
}
