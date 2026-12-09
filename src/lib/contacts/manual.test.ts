/**
 * Adding and renaming contacts by hand.
 *
 * Every refusal is a sentence the UI shows, so the tests assert the wording as
 * well as the effect: a validation that produces the wrong sentence is a bug
 * the user reads.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { and, eq } from 'drizzle-orm'

// A database of its own, before any module reads DATABASE_URL.
const tmpDir = mkdtempSync(join(tmpdir(), 'nuntia-manual-contact-test-'))
const originalDbUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${join(tmpDir, 'test.db')}`
process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32)

const { db, initDatabase } = await import('#/db/index.ts')
const {
  accounts,
  contactContexts,
  contacts,
  contactTags,
  users,
} = await import('#/db/schema.ts')
const { getContactContext } = await import('./context.ts')
const { listContactSuggestions } = await import('./index.ts')
const {
  CONTACT_NAME_MAX,
  createContact,
  updateContactName,
} = await import('./manual.ts')
const { getContactTags } = await import('./tags.ts')
const { migrate } = await import('drizzle-orm/libsql/migrator')

await initDatabase()
await migrate(db, { migrationsFolder: './drizzle' })

const OWNER = 'owner@example.com'
const SECOND_ACCOUNT = 'second@example.com'
const ALEX = 'alex@newco.io'

afterAll(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {}
  if (originalDbUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDbUrl
})

beforeEach(async () => {
  await db.delete(contactTags)
  await db.delete(contactContexts)
  await db.delete(contacts)
  await db.delete(accounts)
  await db.delete(users)

  await db
    .insert(users)
    .values({ id: OWNER, email: OWNER, passwordHash: 'x' })
  await db.insert(accounts).values({
    id: OWNER,
    email: OWNER,
    userId: OWNER,
    refreshTokenEncrypted: 'v1:a:b:c',
  })
})

async function contactRows(email: string) {
  return db
    .select()
    .from(contacts)
    .where(eq(contacts.email, email))
}

describe('createContact', () => {
  test('stores the name under the first account, the notes as user-owned, and the tags', async () => {
    const result = await createContact(OWNER, {
      email: '  Alex@NewCo.io ',
      name: 'Alex Morgan',
      roleCompany: 'CEO · NewCo',
      relationship: 'Met at a conference',
      topics: 'Pricing',
      currentWork: 'Hiring engineers',
      tags: ['client', ' VIP '],
    })

    expect(result).toEqual({ email: ALEX })

    const rows = await contactRows(ALEX)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      accountId: OWNER,
      email: ALEX,
      name: 'Alex Morgan',
    })

    const context = await getContactContext(OWNER, ALEX)
    expect(context).toMatchObject({
      roleCompany: 'CEO · NewCo',
      relationship: 'Met at a conference',
      topics: 'Pricing',
      currentWork: 'Hiring engineers',
      sources: {
        roleCompany: 'user',
        relationship: 'user',
        topics: 'user',
        currentWork: 'user',
      },
    })

    expect(await getContactTags(OWNER, ALEX)).toEqual(['client', 'VIP'])

    // The composer's recipient list offers the new person by name at once.
    const suggestions = await listContactSuggestions([OWNER], [OWNER])
    expect(suggestions).toEqual([
      {
        email: ALEX,
        name: 'Alex Morgan',
        accountId: OWNER,
        lastUsedAt: expect.any(Date),
      },
    ])
  })

  test('accepts a Name <address> entry and keeps only the address', async () => {
    const result = await createContact(OWNER, {
      email: 'Alex Morgan <alex@newco.io>',
    })
    expect(result).toEqual({ email: ALEX })
    expect((await contactRows(ALEX))[0]?.name).toBeNull()
  })

  test('is idempotent: a second call updates in place and duplicates nothing', async () => {
    await createContact(OWNER, { email: ALEX, name: 'Alex Morgan', tags: ['client'] })
    const again = await createContact(OWNER, {
      email: ALEX,
      name: 'Alex M.',
      tags: ['client', 'client'],
    })

    expect(again).toEqual({ email: ALEX })
    const rows = await contactRows(ALEX)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.name).toBe('Alex M.')
    expect(await getContactTags(OWNER, ALEX)).toEqual(['client'])

    const tagRows = await db
      .select()
      .from(contactTags)
      .where(
        and(eq(contactTags.userId, OWNER), eq(contactTags.email, ALEX)),
      )
    expect(tagRows).toHaveLength(1)
  })

  test('a call without a name never erases a learned one', async () => {
    await createContact(OWNER, { email: ALEX, name: 'Alex Morgan' })
    await createContact(OWNER, { email: ALEX })

    expect((await contactRows(ALEX))[0]?.name).toBe('Alex Morgan')
  })

  test('skips blank and unusable tags instead of refusing the contact', async () => {
    const result = await createContact(OWNER, {
      email: ALEX,
      tags: ['client', '   ', 'x'.repeat(40)],
    })
    expect(result).toEqual({ email: ALEX })
    expect(await getContactTags(OWNER, ALEX)).toEqual(['client'])
  })

  test('refuses an invalid address with a sentence and writes nothing', async () => {
    const result = await createContact(OWNER, { email: 'not-an-email' })
    expect(result).toEqual({
      error: '"not-an-email" is not a valid email address.',
    })
    expect(await contactRows('not-an-email')).toHaveLength(0)
    expect(await getContactContext(OWNER, 'not-an-email')).toBeNull()
  })

  test('refuses a name past the cap with a sentence and writes nothing', async () => {
    const longName = 'x'.repeat(CONTACT_NAME_MAX + 1)
    const result = await createContact(OWNER, { email: ALEX, name: longName })
    expect(result).toEqual({
      error: `A contact name is at most ${CONTACT_NAME_MAX} characters.`,
    })
    expect(await contactRows(ALEX)).toHaveLength(0)
  })

  test('strips control characters from a name', async () => {
    const result = await createContact(OWNER, {
      email: ALEX,
      name: '  Alex\tMorgan\n ',
    })
    expect(result).toEqual({ email: ALEX })
    expect((await contactRows(ALEX))[0]?.name).toBe('Alex Morgan')
  })

  test('refuses when no mailbox is connected', async () => {
    await db.delete(accounts)
    const result = await createContact(OWNER, { email: ALEX })
    expect(result).toEqual({
      error: 'Connect a mailbox before adding contacts.',
    })
    expect(await contactRows(ALEX)).toHaveLength(0)
  })
})

describe('updateContactName', () => {
  test('renames the contact on every one of the user’s accounts', async () => {
    await db.insert(accounts).values({
      id: SECOND_ACCOUNT,
      email: SECOND_ACCOUNT,
      userId: OWNER,
      refreshTokenEncrypted: 'v1:a:b:c',
    })
    for (const accountId of [OWNER, SECOND_ACCOUNT]) {
      await db.insert(contacts).values({
        accountId,
        email: ALEX,
        name: null,
        updatedAt: new Date(1_000),
      })
    }

    const result = await updateContactName(OWNER, 'Alex@NewCo.io', 'Alex Morgan')
    expect(result.error).toBeUndefined()

    const rows = await contactRows(ALEX)
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.name).sort()).toEqual([
      'Alex Morgan',
      'Alex Morgan',
    ])
  })

  test('creates the row under the first account when none exists', async () => {
    const result = await updateContactName(OWNER, ALEX, 'Alex Morgan')
    expect(result.error).toBeUndefined()

    const rows = await contactRows(ALEX)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      accountId: OWNER,
      email: ALEX,
      name: 'Alex Morgan',
    })
  })

  test('an explicit empty name clears the stored one', async () => {
    await createContact(OWNER, { email: ALEX, name: 'Alex Morgan' })

    const result = await updateContactName(OWNER, ALEX, '   ')
    expect(result.error).toBeUndefined()
    expect((await contactRows(ALEX))[0]?.name).toBeNull()
  })

  test('refuses an invalid address or an overlong name', async () => {
    expect((await updateContactName(OWNER, 'nope', 'X')).error).toBe(
      '"nope" is not a valid email address.',
    )
    expect(
      (await updateContactName(OWNER, ALEX, 'x'.repeat(CONTACT_NAME_MAX + 1)))
        .error,
    ).toBe(`A contact name is at most ${CONTACT_NAME_MAX} characters.`)
    expect(await contactRows(ALEX)).toHaveLength(0)
  })
})
