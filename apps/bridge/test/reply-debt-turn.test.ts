// The turn-end steps of the reply debt (reply-debt-turn.ts) and the writes under them (reply-debt.ts). Real sqlite file in a private temp
// folder, made-up ids and words. The gates that host these steps are tested through their hosts (main-sdk, sdk-thread/runner).
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReplyDebt } from '../src/reply-debt.ts'
import { debtAtTurnEnd } from '../src/reply-debt-turn.ts'

const OWNER = { trust: 'owner', kind: 'text' }
let home = ''
let file = ''
let db: Database
let debt: ReplyDebt
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'debt-turn-'))
  file = join(home, 'history.sqlite')
  db = new Database(file)
  db.exec('PRAGMA journal_mode = WAL')
  debt = new ReplyDebt(db, () => 1_000)
})
afterEach(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})

const turnEnd = (nudge: (line: string) => boolean) =>
  debtAtTurnEnd({
    home,
    now: () => 2_000,
    session: 'main',
    real: true,
    asked: false,
    ownerStopped: false,
    superseded: false,
    held: false,
    nudge,
  })

describe('a settled row stays settled (R1-7)', () => {
  test('set() does not move an answered, no_answer, posted or abandoned row', () => {
    for (const settled of ['answered', 'no_answer', 'posted', 'abandoned'] as const) {
      const id = `m_${settled}`
      debt.arm('main', 'boats', id, 'Is the boat booked?', OWNER)
      debt.set([id], settled)
      debt.set([id], 'due')
      debt.set([id], 'nudged')
      expect(debt.get(id)?.state).toBe(settled)
    }
  })
  test('a settle that lands between the read and the write of a turn end stays settled', () => {
    debt.arm('main', 'boats', 'm_1', 'Is the boat booked?', OWNER)
    const owed = debt.owed('main') // the turn end has read the row ...
    debt.settle('boats', new Set(['m_1'])) // ... a reply settles it ...
    debt.set(
      owed.map((d) => d.message_id),
      'nudged',
    ) // ... and the turn end writes what it decided
    expect(debt.get('m_1')?.state).toBe('answered')
  })
  test('the turn end reads and writes in one transaction: no other writer gets in between', () => {
    debt.arm('main', 'boats', 'm_1', 'Is the boat booked?', OWNER)
    const other = new Database(file, { readwrite: true })
    other.exec('PRAGMA busy_timeout = 0')
    let blocked = false
    try {
      expect(
        turnEnd(() => {
          try {
            other.run("UPDATE reply_debt SET state='answered' WHERE message_id='m_1'")
          } catch {
            blocked = true
          }
          return true
        }),
      ).toBe('nudge')
    } finally {
      other.close()
    }
    expect(blocked).toBe(true)
    expect(debt.get('m_1')?.state).toBe('nudged')
  })
})
