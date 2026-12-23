// The three-hour limit of the reply debt and a Mac that sleeps in the middle of a turn (#2269): the limit is wall time, so it is asked when a turn
// starts (leftovers of a dead session) and never when the turn that read the message ends. Real sqlite file, made-up ids and words.
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReplyDebt } from '../src/reply-debt.ts'
import { debtAtTurnEnd } from '../src/reply-debt-turn.ts'

const MIN = 60_000
let home = ''
let db: Database
let now = Date.parse('2031-03-10T22:58:00.000Z')
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'talos-night-debt-'))
  db = new Database(join(home, 'history.sqlite'))
  db.exec('PRAGMA journal_mode = WAL')
  now = Date.parse('2031-03-10T22:58:00.000Z')
})
afterEach(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})
function run(sleepMs: number) {
  const debt = new ReplyDebt(db, () => now)
  debt.arm('main', 'trip', 'm_1', 'Can you book the ferry?', { trust: 'owner', kind: 'text' })
  now += 2 * MIN // two minutes of work, then the lid closes
  now += sleepMs // the clock is set, not stepped: nothing ran meanwhile
  now += 3 * MIN // three more minutes of work after the wake, then the turn ends with no reply
  const lines: string[] = []
  const kind = debtAtTurnEnd({
    home,
    now: () => now,
    session: 'main',
    real: true,
    asked: false,
    ownerStopped: false,
    superseded: false,
    held: false,
    nudge: (l) => lines.push(l) > 0,
  })
  return { kind, nudges: lines.length, state: debt.get('m_1')?.state }
}
test('a turn that slept 9 h in the middle and ends without an answer gets its one more pass too', () => {
  expect(run(9 * 60 * MIN)).toEqual({ kind: 'nudge', nudges: 1, state: 'nudged' })
})
