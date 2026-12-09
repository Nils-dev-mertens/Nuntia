/**
 * Every contact the app knows, with the short relationship description.
 *
 * The address book is the mail itself, so this is built from the learned
 * contacts and unioned with any profile that has no contact row — a note must
 * never become invisible because its address was not seen in a recent sync.
 * Alphabetical rather than by recency: a directory is for finding a person, and
 * recency is already what the inbox is for.
 */

import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  createFileRoute,
  Link,
  redirect,
  useNavigate,
  useRouter,
} from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowRight,
  ChevronRight,
  Clock,
  MailX,
  Plus,
  Search,
  Users,
  X,
} from 'lucide-react'

import { AppShell } from '#/components/app-shell.tsx'
import { ContactNav } from '#/components/contact-nav.tsx'
import { createContactAction } from '#/lib/contacts/actions.ts'
import { fetchContactDirectory } from '#/lib/contacts/directory.ts'
import type { ContactView } from '#/lib/contacts/views.ts'
import {
  contactMatchesView,
  tagColor,
  VIEW_LABELS,
  VIEW_ORDER,
} from '#/lib/contacts/views.ts'
import { cn } from '#/lib/utils'

export const Route = createFileRoute('/contacts/')({
  loader: async () => {
    const payload = await fetchContactDirectory()
    if (!payload.signedIn) throw redirect({ to: '/sign-in' })
    return payload
  },
  component: ContactsPage,
})

/** One or two letters for the avatar; the page does not need the full helper. */
function initialsOf(name: string | null, email: string): string {
  const words = (name ?? '')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
  if (words.length > 0) {
    const first = words[0]?.at(0) ?? ''
    const last = words.length > 1 ? (words.at(-1)?.at(0) ?? '') : ''
    return (first + last).toUpperCase()
  }
  return (email.split('@')[0] ?? email).slice(0, 2).toUpperCase()
}

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(iso))
}

const VIEW_ICONS: Record<ContactView, typeof Users> = {
  all: Users,
  recent: Clock,
  'needs-follow-up': AlertTriangle,
  'no-reply': MailX,
}

/** The uppercase micro-label a rail section starts with. */
function railLabel(text: string) {
  return (
    <span className="px-2 pt-1 text-[10px] font-semibold tracking-[0.12em] text-muted-foreground/70 uppercase">
      {text}
    </span>
  )
}

/**
 * The hand-add form.
 *
 * There is no dialog primitive in `components/ui`, so this is a plain panel
 * over the page. Tags typed comma-separated are matched case-insensitively
 * against the vocabulary the directory already carries, so "client" lands on
 * the existing "CLIENT" spelling instead of creating a near-duplicate.
 */
function NewContactDialog({
  vocabulary,
  onClose,
}: {
  vocabulary: string[]
  onClose: () => void
}) {
  const router = useRouter()
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [roleCompany, setRoleCompany] = useState('')
  const [context, setContext] = useState('')
  const [tags, setTags] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const inputClass =
    'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring'

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return

    const typed = tags
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0)
      .map((tag) => {
        const known = vocabulary.find(
          (word) => word.toLowerCase() === tag.toLowerCase(),
        )
        return known ?? tag
      })

    setPending(true)
    setError(null)
    try {
      const result = await createContactAction({
        data: {
          email,
          name: name.trim() || null,
          roleCompany,
          currentWork: context,
          tags: typed,
        },
      })
      if (result.error || !result.email) {
        setError(result.error ?? 'That contact could not be saved.')
        return
      }
      // The directory lists the new person, so its loader has to re-run before
      // the detail page reads it.
      await router.invalidate()
      await navigate({
        to: '/contacts/$email',
        params: { email: result.email },
      })
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setPending(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="New contact"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <form
        onSubmit={(event) => void submit(event)}
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-md space-y-3 rounded-lg border border-border bg-card p-4 shadow-lg"
      >
        <h2 className="text-base font-semibold text-foreground">New contact</h2>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            Email *
          </span>
          <input
            type="text"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="alex@newco.io"
            autoComplete="off"
            className={inputClass}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">Name</span>
          <input
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Alex Morgan"
            maxLength={200}
            autoComplete="off"
            className={inputClass}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            Company / role
          </span>
          <input
            type="text"
            value={roleCompany}
            onChange={(event) => setRoleCompany(event.target.value)}
            placeholder="CEO · NewCo"
            autoComplete="off"
            className={inputClass}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            Context
          </span>
          <textarea
            value={context}
            onChange={(event) => setContext(event.target.value)}
            placeholder="How you know them, what you are working on together"
            rows={3}
            className={cn(inputClass, 'resize-y')}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            Tags
          </span>
          <input
            type="text"
            value={tags}
            onChange={(event) => setTags(event.target.value)}
            placeholder="client, investor"
            autoComplete="off"
            className={inputClass}
          />
        </label>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={pending || !email.trim()}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {pending ? 'Saving…' : 'Add contact'}
          </button>
        </div>
      </form>
    </div>
  )
}

function ContactsPage() {
  const data = Route.useLoaderData()
  const [query, setQuery] = useState('')
  const [activeTag, setActiveTag] = useState<string | null>(null)
  /** The organisation domain being filtered on, or null for all of them. */
  const [activeOrg, setActiveOrg] = useState<string | null>(null)
  /** The smart view the collections rail has selected. */
  const [view, setView] = useState<ContactView>('all')
  const [dialogOpen, setDialogOpen] = useState(false)
  const deferredQuery = useDeferredValue(query)
  const searchRef = useRef<HTMLInputElement>(null)

  // `/` jumps to the search box, the way a list this long is normally scanned.
  // Skipped while the user is already typing somewhere, so the character still
  // works as itself in a field.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) {
        return
      }
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      ) {
        return
      }
      event.preventDefault()
      searchRef.current?.focus()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const needle = deferredQuery.trim().toLowerCase()
  const filtering =
    needle.length > 0 ||
    activeTag !== null ||
    activeOrg !== null ||
    view !== 'all'

  // Filtered in the browser on purpose: the directory is already one read of at
  // most a thousand people, and a search that waited for a round trip would be
  // slower than the typing that prompted it.
  const contacts = useMemo(
    () =>
      data.contacts.filter((contact) => {
        if (view !== 'all' && !contactMatchesView(contact, view)) {
          return false
        }
        if (activeOrg && contact.organization?.domain !== activeOrg) {
          return false
        }
        if (
          activeTag &&
          !contact.tags.some(
            (tag) => tag.toLowerCase() === activeTag.toLowerCase(),
          )
        ) {
          return false
        }
        if (needle.length === 0) return true
        return [
          contact.name,
          contact.email,
          contact.description,
          contact.organization?.name,
          contact.organization?.domain,
          ...contact.tags,
        ].some((value) => value?.toLowerCase().includes(needle))
      }),
    [data.contacts, needle, activeTag, activeOrg, view],
  )

  /** Live count per smart view, for the rail's badges and the follow-up card. */
  const viewCounts = useMemo(() => {
    const counts = {
      all: data.contacts.length,
      recent: 0,
      'needs-follow-up': 0,
      'no-reply': 0,
    } as Record<ContactView, number>
    for (const contact of data.contacts) {
      for (const option of VIEW_ORDER) {
        if (option !== 'all' && contactMatchesView(contact, option)) {
          counts[option] += 1
        }
      }
    }
    return counts
  }, [data.contacts])

  /** One entry per tag, with how many contacts carry it. */
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const contact of data.contacts) {
      for (const tag of contact.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1)
      }
    }
    return new Map(
      [...counts].sort((a, b) =>
        a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }),
      ),
    )
  }, [data.contacts])

  const allTags = useMemo(() => [...tagCounts.keys()], [tagCounts])

  /**
   * One entry per organisation domain, named after the domain's own label,
   * with how many contacts belong to it.
   */
  const allOrganizations = useMemo(() => {
    const byDomain = new Map<string, { name: string; count: number }>()
    for (const contact of data.contacts) {
      if (!contact.organization) continue
      const existing = byDomain.get(contact.organization.domain)
      byDomain.set(contact.organization.domain, {
        name: contact.organization.name,
        count: (existing?.count ?? 0) + 1,
      })
    }
    return [...byDomain].sort((a, b) =>
      a[1].name.localeCompare(b[1].name, undefined, { sensitivity: 'base' }),
    )
  }, [data.contacts])

  const companyCount = allOrganizations.length

  function clearFilters() {
    setQuery('')
    setActiveTag(null)
    setActiveOrg(null)
    setView('all')
  }

  const followUpCount = viewCounts['needs-follow-up']

  return (
    <AppShell accounts={data.accounts} nav={<ContactNav active="index" />}>
      <div className="mx-auto flex w-full max-w-6xl gap-6 px-4 py-6 sm:px-6 sm:py-8">
        {/** The collections rail: hidden on small screens, where the chip rows below carry the same filters. */}
        <aside className="hidden w-60 shrink-0 flex-col gap-3 lg:flex">
          <div className="rounded-lg border border-border bg-card py-1">
            {railLabel('Smart views')}
            {VIEW_ORDER.map((option) => {
              const Icon = VIEW_ICONS[option]
              const active = view === option
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setView(option)}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] transition-colors',
                    active
                      ? 'bg-primary/15 font-medium text-primary'
                      : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                  )}
                >
                  <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {VIEW_LABELS[option]}
                  </span>
                  <span className="shrink-0 text-[11px] tabular-nums">
                    {viewCounts[option]}
                  </span>
                </button>
              )
            })}

            <div
              role="separator"
              className="mx-2 my-1 border-t border-border"
            />

            {railLabel('Tags')}
            {allTags.map((tag) => {
              const active =
                activeTag !== null &&
                activeTag.toLowerCase() === tag.toLowerCase()
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveTag(active ? null : tag)}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] transition-colors',
                    active
                      ? 'bg-primary/15 font-medium text-primary'
                      : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: tagColor(tag) }}
                  />
                  <span className="min-w-0 flex-1 truncate">{tag}</span>
                  <span className="shrink-0 text-[11px] tabular-nums">
                    {tagCounts.get(tag) ?? 0}
                  </span>
                </button>
              )
            })}
            {allTags.length === 0 ? (
              <p className="px-3 pb-1 text-[11px] text-muted-foreground">
                No tags yet — add one on a person.
              </p>
            ) : null}
            <Link
              to="/contacts/tags"
              className="block px-3 pb-1 pt-0.5 text-[10px] font-semibold tracking-[0.12em] text-muted-foreground uppercase transition-colors hover:text-foreground"
            >
              Manage tags
            </Link>

            <div
              role="separator"
              className="mx-2 my-1 border-t border-border"
            />

            {railLabel('Companies')}
            {allOrganizations.map(([domain, org]) => {
              const active = activeOrg === domain
              return (
                <button
                  key={domain}
                  type="button"
                  aria-pressed={active}
                  title={domain}
                  onClick={() => setActiveOrg(active ? null : domain)}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] transition-colors',
                    active
                      ? 'bg-primary/15 font-medium text-primary'
                      : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="flex size-5 shrink-0 items-center justify-center rounded bg-primary/15 text-[9px] font-semibold text-primary"
                  >
                    {initialsOf(org.name, domain)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{org.name}</span>
                  <span className="shrink-0 text-[11px] tabular-nums">
                    {org.count}
                  </span>
                </button>
              )
            })}
            {allOrganizations.length === 0 ? (
              <p className="px-3 pb-1 text-[11px] text-muted-foreground">
                No company addresses yet.
              </p>
            ) : null}
            <Link
              to="/contacts/organisations"
              className="block px-3 pb-1 pt-0.5 text-[10px] font-semibold tracking-[0.12em] text-muted-foreground uppercase transition-colors hover:text-foreground"
            >
              View all
            </Link>
          </div>

          {followUpCount > 0 ? (
            <div className="rounded-lg border border-border bg-muted/40 p-3">
              <div className="flex items-center gap-1.5 text-warning">
                <AlertTriangle
                  aria-hidden="true"
                  className="size-3.5 shrink-0"
                />
                <span className="text-[10px] font-semibold tracking-[0.12em] uppercase">
                  Follow-up queue
                </span>
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                {followUpCount}{' '}
                {followUpCount === 1 ? 'contact is' : 'contacts are'} waiting
                on a reply from you.
              </p>
              <button
                type="button"
                onClick={() => setView('needs-follow-up')}
                className="mt-2 inline-flex w-full items-center justify-center gap-1 rounded-md bg-primary px-2 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
              >
                Review queue
                <ArrowRight aria-hidden="true" className="size-3" />
              </button>
            </div>
          ) : null}
        </aside>

        <div className="min-w-0 flex-1">
          <header>
            <h1 className="text-2xl font-bold">Contacts</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {filtering ? (
                <>
                  {contacts.length} of {data.contacts.length}{' '}
                  {data.contacts.length === 1 ? 'person' : 'people'} match.{' '}
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="font-medium text-primary hover:underline"
                  >
                    Clear
                  </button>
                </>
              ) : (
                <>
                  {data.contacts.length}{' '}
                  {data.contacts.length === 1 ? 'person' : 'people'} across{' '}
                  {companyCount}{' '}
                  {companyCount === 1 ? 'company' : 'companies'} ·{' '}
                  {followUpCount} need follow-up
                </>
              )}
            </p>
          </header>

        <div className="mt-5 flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-card px-3 focus-within:ring-2 focus-within:ring-ring">
            <Search
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setQuery('')
              }}
              placeholder="Search by name, address, description or tag"
              aria-label="Search contacts"
              className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/70"
            />
            {query.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setQuery('')
                  searchRef.current?.focus()
                }}
                aria-label="Clear search"
                className="shrink-0 rounded-[4px] p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            ) : (
              <kbd className="hidden shrink-0 rounded border border-border px-1.5 text-[10px] text-muted-foreground sm:block">
                /
              </kbd>
            )}
          </div>
          <button
            type="button"
            onClick={() => setDialogOpen(true)}
            className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            <Plus aria-hidden="true" className="size-4" />
            New contact
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5 lg:hidden">
          <span className="text-[10px] font-semibold tracking-[0.12em] text-muted-foreground/70 uppercase">
            Tags
          </span>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={activeTag === tag}
              onClick={() => setActiveTag(activeTag === tag ? null : tag)}
              className={cn(
                'rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                activeTag === tag
                  ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                  : 'border-border text-muted-foreground hover:bg-muted/40 hover:text-foreground',
              )}
            >
              {tag}
            </button>
          ))}
          {allTags.length === 0 ? (
            <span className="text-[11px] text-muted-foreground">
              No tags yet — add one on a person.
            </span>
          ) : null}
          {/** The vocabulary itself lives on its own screen, like a settings panel. */}
          <Link
            to="/contacts/tags"
            className="ml-auto shrink-0 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            Manage tags
          </Link>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5 lg:hidden">
          <span className="text-[10px] font-semibold tracking-[0.12em] text-muted-foreground/70 uppercase">
            Organisations
          </span>
          {allOrganizations.map(([domain, org]) => (
            <button
              key={domain}
              type="button"
              aria-pressed={activeOrg === domain}
              title={domain}
              onClick={() => setActiveOrg(activeOrg === domain ? null : domain)}
              className={cn(
                'rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                activeOrg === domain
                  ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                  : 'border-border text-muted-foreground hover:bg-muted/40 hover:text-foreground',
              )}
            >
              {org.name}
            </button>
          ))}
          {allOrganizations.length === 0 ? (
            <span className="text-[11px] text-muted-foreground">
              No company addresses yet — personal mail stays ungrouped.
            </span>
          ) : null}
          {/** The grouped view has its own tab; this row stays for quick filters. */}
          <Link
            to="/contacts/organisations"
            className="ml-auto shrink-0 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            View all
          </Link>
        </div>

        {data.contacts.length === 0 ? (
          <p className="mt-6 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
            No contacts yet. Add someone by hand with “New contact” above, or
            they appear here as your mail syncs.
          </p>
        ) : contacts.length === 0 ? (
          <p className="mt-6 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
            No contact matches that. Try a shorter name, an address, or one of
            the tags above.
          </p>
        ) : (
          <ul className="mt-6 divide-y divide-border rounded-lg border border-border bg-card">
            {contacts.map((contact) => (
              <li key={contact.email}>
                <Link
                  to="/contacts/$email"
                  params={{ email: contact.email }}
                  className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/40"
                >
                  <span
                    aria-hidden="true"
                    className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary"
                  >
                    {initialsOf(contact.name, contact.email)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">
                      {contact.name ?? contact.email}
                    </span>
                    {contact.name ? (
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {contact.email}
                      </span>
                    ) : null}
                    <span
                      className={cn(
                        'mt-0.5 block text-xs text-muted-foreground',
                        contact.description ? 'line-clamp-2' : 'italic',
                      )}
                    >
                      {contact.description ?? 'No relationship description yet'}
                    </span>
                    {contact.tags.length > 0 || contact.organization ? (
                      <span className="mt-1 flex flex-wrap items-center gap-1">
                        {contact.organization ? (
                          <span
                            title={`Organisation · ${contact.organization.domain}`}
                            className="rounded-full border border-border px-1.5 py-0.5 text-[10.5px] text-muted-foreground"
                          >
                            {contact.organization.name}
                          </span>
                        ) : null}
                        {contact.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full border border-border bg-muted/40 px-1.5 py-0.5 text-[10.5px] text-muted-foreground"
                          >
                            {tag}
                          </span>
                        ))}
                      </span>
                    ) : null}
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                      {contact.lastInteractionAt ? (
                        <time dateTime={contact.lastInteractionAt}>
                          Last activity {formatDate(contact.lastInteractionAt)}
                        </time>
                      ) : (
                        <span>No threads yet</span>
                      )}
                      {contact.latestThreadSubject ? (
                        <span className="truncate">
                          Latest: {contact.latestThreadSubject}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {contact.importance !== null ? (
                    <span className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                      {contact.importance}/10
                    </span>
                  ) : null}
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                </Link>
              </li>
            ))}
          </ul>
        )}

          {dialogOpen ? (
            <NewContactDialog
              vocabulary={allTags}
              onClose={() => setDialogOpen(false)}
            />
          ) : null}
        </div>
      </div>
    </AppShell>
  )
}
