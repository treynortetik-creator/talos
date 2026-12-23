// The turn-end steps of the reply debt (reply-debt-turn.ts) and the writes under them (reply-debt.ts). Real sqlite file in a private temp
// folder, made-up ids and words. The gates that host these steps are tested through their hosts (main-sdk, sdk-thread/runner).
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReplyDebt } from '../src/reply-debt.ts'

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
})
