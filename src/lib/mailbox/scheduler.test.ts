/**
 * Scheduled sends.
 *
 * Scheduling stores a pending row; dispatch sends the rows whose time has come
 * through the ordinary send path (here with a fake provider client) and marks
 * each row `sent` or `failed`. The time validation is asserted by its sentence,
 * like the send path's, because the composer shows it verbatim.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A database of its own, before any module reads DATABASE_URL.
const tmpDir = mkdtempSync(join(tmpdir(), 'nuntia-scheduler-test-'))
const originalDbUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${join(tmpDir, 'test.db')}`
process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32)

const { db, initDatabase } = await import('#/db/index.ts')
const { accounts, scheduledSends, sessions, users } =
  await import('#/db/schema.ts')
const { registerUser } = await import('#/lib/auth/index.ts')
const { FakeMailboxClient } = await import('./fake.ts')
const {
  cancelScheduledSend,
  dispatchDueScheduledSends,
  listScheduledSends,
  MAX_SCHEDULE_HORIZON_MS,
  MIN_SCHEDULE_LEAD_MS,
  scheduleMessage,
} = await import('./scheduler.ts')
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
  await db.delete(scheduledSends)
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

function schedule(overrides: Record<string, unknown> = {}, sendAt?: number) {
  return scheduleMessage({
    userId: OWNER,
    accountId: OWNER,
    to: ['friend@example.com'],
    cc: [],
    bcc: [],
    subject: 'Scheduled hello',
    body: 'Sending later.',
    sendAt: sendAt ?? Date.now() + 60 * 60 * 1000, // one hour out, comfortably valid
    ...overrides,
  })
}

describe('scheduleMessage', () => {
  test('stores a pending row with the chosen time', async () => {
    const sendAt = Date.now() + 3_600_000
    const row = await schedule({}, sendAt)

    expect(row.status).toBe('pending')
    expect(row.sendAt.getTime()).toBe(sendAt)

    const listed = await listScheduledSends(OWNER)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.subject).toBe('Scheduled hello')
  })

  test('refuses a time in the past', async () => {
    await expect(schedule({}, Date.now() - 1000)).rejects.toThrow(
      /at least a minute in the future/i,
    )
  })

  test('refuses a time too far ahead', async () => {
    await expect(
      schedule({}, Date.now() + MAX_SCHEDULE_HORIZON_MS + 60_000),
    ).rejects.toThrow(/no more than a year/i)
  })

  test('refuses a time within the minimum lead', async () => {
    await expect(
      schedule({}, Date.now() + MIN_SCHEDULE_LEAD_MS - 1000),
    ).rejects.toThrow(/at least a minute in the future/i)
  })

  test('refuses an empty message', async () => {
    await expect(schedule({ body: '  ' })).rejects.toThrow(/empty message/i)
  })

  test('refuses a mailbox the user does not own', async () => {
    await expect(
      schedule({ userId: OTHER, accountId: OWNER }),
    ).rejects.toThrow()
  })
})

describe('cancelScheduledSend', () => {
  test('cancels a pending row and leaves a finished one alone', async () => {
    const row = await schedule()

    expect(await cancelScheduledSend(OWNER, row.id)).toBe(true)
    expect((await listScheduledSends(OWNER))[0]?.status).toBe('cancelled')

    // A second cancel is a no-op, and another user cannot cancel it.
    expect(await cancelScheduledSend(OWNER, row.id)).toBe(false)
    expect(await cancelScheduledSend(OTHER, row.id)).toBe(false)
  })
})

describe('dispatchDueScheduledSends', () => {
  test('sends only the rows whose time has come and marks them sent', async () => {
    // Scheduled at the earliest valid time; dispatched as if that time passed.
    const dueAt = Date.now() + 61_000
    const due = await schedule({ subject: 'Due now' }, dueAt)
    // A row still in the future must not be dispatched.
    await schedule({ subject: 'Later today' }, Date.now() + 3_600_000)

    const client = new FakeMailboxClient()
    const result = await dispatchDueScheduledSends(OWNER, {
      clientFor: async () => client,
      now: new Date(dueAt + 1000),
    })

    expect(result).toEqual({ sent: 1, failed: 0 })
    expect(client.started).toHaveLength(1)
    expect(client.started[0]?.subject).toBe('Due now')

    const listed = await listScheduledSends(OWNER)
    const dueRow = listed.find((row) => row.id === due.id)
    expect(dueRow?.status).toBe('sent')
    expect(dueRow?.threadId).toBe('thread-new-1')
    expect(dueRow?.sentAt).not.toBeNull()
    expect(listed.find((row) => row.subject === 'Later today')?.status).toBe(
      'pending',
    )
  })

  test('a recipient name set at scheduling time survives the dispatch', async () => {
    const dueAt = Date.now() + 61_000
    await schedule({ to: ['Alice <alice@example.com>'] }, dueAt)

    const client = new FakeMailboxClient()
    const result = await dispatchDueScheduledSends(OWNER, {
      clientFor: async () => client,
      now: new Date(dueAt + 1000),
    })

    expect(result).toEqual({ sent: 1, failed: 0 })
    expect(client.started[0]?.to).toEqual([
      { email: 'alice@example.com', name: 'Alice' },
    ])
  })

  test('marks a refused send as failed with the provider sentence and keeps going', async () => {
    const dueAt = Date.now() + 61_000
    await schedule({ subject: 'Will fail' }, dueAt)
    await schedule({ subject: 'Will send' }, dueAt + 500)

    const client = new FakeMailboxClient()
    client.sendNewMessage = async () => {
      throw new Error('The grant was revoked.')
    }

    const result = await dispatchDueScheduledSends(OWNER, {
      clientFor: async () => client,
      now: new Date(dueAt + 60_000),
    })

    expect(result).toEqual({ sent: 0, failed: 2 })

    const listed = await listScheduledSends(OWNER)
    expect(listed.every((row) => row.status === 'failed')).toBe(true)
    expect(listed[0]?.error).toContain('revoked')

    // A failed row is never dispatched again.
    const again = await dispatchDueScheduledSends(OWNER, {
      clientFor: async () => new FakeMailboxClient(),
      now: new Date(),
    })
    expect(again).toEqual({ sent: 0, failed: 0 })
  })

  test('a cancelled row is never dispatched', async () => {
    const dueAt = Date.now() + 61_000
    const row = await schedule({}, dueAt)
    await cancelScheduledSend(OWNER, row.id)

    const client = new FakeMailboxClient()
    const result = await dispatchDueScheduledSends(OWNER, {
      clientFor: async () => client,
      now: new Date(dueAt + 1000),
    })

    expect(result).toEqual({ sent: 0, failed: 0 })
    expect(client.started).toHaveLength(0)
  })
})
