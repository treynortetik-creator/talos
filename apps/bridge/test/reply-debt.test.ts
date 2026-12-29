// The record of owner messages read and not yet answered (reply-debt.ts). In-memory database, made-up ids and words.
import { Database } from 'bun:sqlite'
import { beforeEach, expect, test } from 'bun:test'
import { owesAnswer, ReplyDebt } from '../src/reply-debt.ts'

const OWNER = { trust: 'owner', kind: 'text' }
let now = 1_000_000
let db: Database
let debt: ReplyDebt
beforeEach(() => {
  now = 1_000_000
  db = new Database(':memory:')
  debt = new ReplyDebt(db, () => now)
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

test('a post settles only what was waiting when the call started', () => {
  debt.arm('main', 'general', 'm_1', 'one', OWNER)
  const snap = debt.snapshot('general')
  now += 10
  debt.arm('main', 'general', 'm_2', 'two, sent while the reply was uploading', OWNER)
  expect(debt.settle('general', snap)).toBe(1)
  expect(debt.owed('main').map((d) => d.message_id)).toEqual(['m_2'])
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
