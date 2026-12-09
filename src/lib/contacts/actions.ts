/**
 * Server-function wrappers for the hand-written contact operations.
 *
 * The pages call these; the lib functions in `manual.ts` stay directly
 * testable. Every refusal is a sentence the UI shows inline, so the shape is
 * `{ error, ... }` with `error: null` on success.
 */

import { createServerFn } from '@tanstack/react-start'

import { getSession } from '#/lib/auth/index.ts'

import type { CreateContactInput } from './manual.ts'
import { createContact, updateContactName } from './manual.ts'

export type CreateContactResult = { error: string | null; email: string | null }

function textField(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string') return undefined
  return value
}

export const createContactAction = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => data)
  .handler(async ({ data }): Promise<CreateContactResult> => {
    const session = await getSession()
    if (!session) return { error: 'You are not signed in.', email: null }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'That contact could not be read.', email: null }
    }
    const raw = data as Record<string, unknown>

    const email = textField(raw.email)
    if (typeof email !== 'string' || !email.trim()) {
      return { error: 'An email address is required.', email: null }
    }
    const name = textField(raw.name)
    if (name !== undefined && name !== null && typeof name !== 'string') {
      return { error: 'That name could not be read.', email: null }
    }
    const roleCompany = textField(raw.roleCompany)
    const relationship = textField(raw.relationship)
    const topics = textField(raw.topics)
    const currentWork = textField(raw.currentWork)
    for (const field of [roleCompany, relationship, topics, currentWork]) {
      if (field !== undefined && field !== null && typeof field !== 'string') {
        return { error: 'That contact could not be read.', email: null }
      }
    }
    if (raw.tags !== undefined && !Array.isArray(raw.tags)) {
      return { error: 'That contact could not be read.', email: null }
    }
    const tags = (raw.tags as unknown[] | undefined)?.filter(
      (tag): tag is string => typeof tag === 'string',
    )

    const input: CreateContactInput = {
      email,
      name,
      roleCompany: roleCompany ?? undefined,
      relationship: relationship ?? undefined,
      topics: topics ?? undefined,
      currentWork: currentWork ?? undefined,
      tags,
    }

    const result = await createContact(session.userId, input)
    if ('error' in result) return { error: result.error, email: null }
    return { error: null, email: result.email }
  })

export const updateContactNameAction = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => data)
  .handler(
    async ({ data }): Promise<{ error: string | null }> => {
      const session = await getSession()
      if (!session) return { error: 'You are not signed in.' }

      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { error: 'That name could not be read.' }
      }
      const raw = data as Record<string, unknown>
      if (typeof raw.email !== 'string' || !raw.email.trim()) {
        return { error: 'An email address is required.' }
      }
      if (raw.name !== null && typeof raw.name !== 'string') {
        return { error: 'That name could not be read.' }
      }

      const result = await updateContactName(
        session.userId,
        raw.email,
        raw.name,
      )
      return { error: result.error ?? null }
    },
  )
