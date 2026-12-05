/**
 * Concepts: the unsent new thread.
 *
 * The store is exercised against a real (temporary) database, with the same
 * ownership setup as the send tests: a concept may only be written for a
 * mailbox the user owns, and the save validates exactly what the send would.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A database of its own, before any module reads DATABASE_URL.
const tmpDir = mkdtempSync(join(tmpdir(), 'nuntia-concepts-test-'))
const originalDbUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${join(tmpDir, 'test.db')}`
process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32)

const { db, initDatabase } = await import('#/db/index.ts')
const { accounts, sessions, users } = await import('#/db/schema.ts')
const { registerUser } = await import('#/lib/auth/index.ts')
const {
  deleteConcept,
  deleteConceptById,
  getConcept,
  listConcepts,
  saveConcept,
} = await import('./concepts.ts')
const { migrate } = await import('drizzle-orm/libsql/migrator')

await initDatabase()
await migrate(db, { migrationsFolder: './drizzle' })

const OWNER = 'owner@example.com'
const OTHER = 'other@example.com'
const PASSWORD = 'correct horse battery'

afterAll(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {}
  if (originalDbUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDbUrl
})

beforeEach(async () => {
  await db.delete(sessions)
  await db.delete(accounts)
  await db.delete(users)

  await registerUser({ email: OWNER, password: PASSWORD })
  await registerUser({ email: OTHER, password: PASSWORD })
  await db.insert(accounts).values({
    id: OWNER,
    email: OWNER,
    userId: OWNER,
    refreshTokenEncrypted: 'v1:a:b:c',
  })
})

function save(overrides: Record<string, unknown> = {}) {
  return saveConcept({
    userId: OWNER,
    accountId: OWNER,
    to: ['friend@example.com'],
    cc: [],
    bcc: [],
    subject: 'Draft subject',
    body: 'A body that was never sent.',
    ...overrides,
  })
}

describe('saveConcept', () => {
  test('saves an unsent thread and lists it', async () => {
    const concept = await save()

    expect(concept.accountId).toBe(OWNER)
    expect(concept.body).toBe('A body that was never sent.')

    const listed = await listConcepts(OWNER)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.subject).toBe('Draft subject')
  })

  test('saving again for the same mailbox overwrites instead of duplicating', async () => {
    await save({ subject: 'First version' })
    await save({ subject: 'Second version', body: 'Edited body.' })

    const listed = await listConcepts(OWNER)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.subject).toBe('Second version')
    expect(listed[0]?.body).toBe('Edited body.')
  })

  test('refuses an empty body — an empty composer is not a concept', async () => {
    await expect(save({ body: '   ' })).rejects.toThrow(/nothing to save/i)
    expect(await listConcepts(OWNER)).toHaveLength(0)
  })

  test('refuses a recipient the send path would refuse', async () => {
    await expect(save({ to: ['not-an-address'] })).rejects.toThrow(
      /not a valid email address/i,
    )
  })

  test('refuses a mailbox the user does not own', async () => {
    await expect(save({ userId: OTHER, accountId: OWNER })).rejects.toThrow()
  })
})

describe('getConcept / deleteConcept', () => {
  test('reads back the concept for a mailbox and deletes it', async () => {
    await save()

    const found = await getConcept(OWNER, OWNER)
    expect(found?.to).toEqual(['friend@example.com'])

    await deleteConcept(OWNER, OWNER)
    expect(await getConcept(OWNER, OWNER)).toBeNull()
  })

  test('deleteConceptById only removes the user\u2019s own row', async () => {
    const concept = await save()

    await deleteConceptById(OTHER, concept.id)
    expect(await getConcept(OWNER, OWNER)).not.toBeNull()

    await deleteConceptById(OWNER, concept.id)
    expect(await getConcept(OWNER, OWNER)).toBeNull()
  })
})
