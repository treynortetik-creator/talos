// The record of owner messages read and not yet answered (reply-debt.ts). In-memory database, made-up ids and words.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { DEBT_MAX_AGE_MS, owesAnswer, ReplyDebt } from '../src/reply-debt.ts'

const OWNER = { trust: 'owner', kind: 'text' }
let now = 1_000_000
let db: Database
let debt: ReplyDebt
beforeEach(() => {
  now = 1_000_000
  db = new Database(':memory:')
  debt = new ReplyDebt(db, () => now)
})

describe('arming', () => {
  test('an owner text or file is armed once; a read again does not arm it twice', () => {
    expect(debt.arm('main', 'general', 'm_1', 'Please book the boat for Ferris Quay', OWNER)).toBe(true)
    expect(debt.arm('main', 'general', 'm_1', 'Please book the boat for Ferris Quay', OWNER)).toBe(false)
    expect(debt.arm('main', 'general', 'm_2', 'files', { trust: 'owner', kind: 'file' })).toBe(true)
    expect(debt.owed('main').map((d) => d.message_id)).toEqual(['m_1', 'm_2'])
  })
  test('a hand-off, a schedule, a wake, a fleet message, a card tap and an outside sender owe nothing', () => {
    for (const meta of [
      { trust: 'agent', kind: 'handoff' },
      { trust: 'owner', kind: 'schedule_run' },
      { trust: 'agent', kind: 'wake' },
      { trust: 'agent', kind: 'fleet' },
      { trust: 'owner', kind: 'card_action' },
      { trust: 'external', kind: 'text' },
      { trust: 'outside', kind: 'text' },
      {},
    ])
      expect(debt.arm('main', 'general', `m_${JSON.stringify(meta).length}x`, 'hi', meta)).toBe(false)
    expect(debt.owed('main')).toEqual([])
    expect(owesAnswer({ trust: 'owner', kind: 'text' })).toBe(true)
  })
})

describe('settling', () => {
  test('a post settles only what was waiting when the call started', () => {
    debt.arm('main', 'general', 'm_1', 'one', OWNER)
    const snap = debt.snapshot('general')
    now += 10
    debt.arm('main', 'general', 'm_2', 'two, sent while the reply was uploading', OWNER)
    expect(debt.settle('general', snap)).toBe(1)
    expect(debt.owed('main').map((d) => d.message_id)).toEqual(['m_2'])
  })
})

describe('age, restarts and states', () => {
  test('a row older than three hours is given up when read', () => {
    debt.arm('main', 'general', 'm_1', 'one', OWNER)
    now += DEBT_MAX_AGE_MS + 1
    expect(debt.owed('main')).toEqual([])
    expect(debt.get('m_1')?.state).toBe('abandoned')
  })
  test('a session that started over abandons what it had read', () => {
    debt.arm('main', 'general', 'm_1', 'one', OWNER)
    debt.arm('boats', 'boats', 'm_2', 'two', OWNER)
    debt.abandon('main')
    expect(debt.owed('main')).toEqual([])
    expect(debt.owed('boats')).toHaveLength(1)
    expect(debt.settle('general', new Set(['m_1']))).toBe(1) // the resumed session answers it all the same
    expect(debt.get('m_1')?.state).toBe('answered')
  })
})

describe('a table that fails', () => {
  test('a database that cannot be written never throws: no debt, and the failure is said', () => {
    const said: string[] = []
    const closed = new Database(':memory:')
    const bad = new ReplyDebt(
      closed,
      () => now,
      (m) => said.push(m),
    )
    closed.close()
    expect(bad.arm('main', 'general', 'm_1', 'hi', OWNER)).toBe(false)
    expect(bad.snapshot('general').size).toBe(0)
    expect(bad.settle('general')).toBe(0)
    expect(bad.owed('main')).toEqual([])
    expect(said.length).toBeGreaterThan(0)
  })
})
