// The hand-off ledger on its own (docs/OPTION-C.md "Hand-offs"): the daily window, what survives a restart, and two
// processes asking for the last slot. Times are fixed, so none of this depends on the wall clock.

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HANDOFF_DAILY_LIMIT, HandoffLedger, type HandoffRow } from '../src/worker/handoff.ts'

const ZONE = 'Etc/GMT+5' // UTC-5 all year: local midnight is 05:00Z
const at = (iso: string) => Date.parse(iso)
let n = 0
const row = (over: Partial<HandoffRow> & { at: number }): HandoffRow => ({
  id: `h_${String(++n).padStart(4, '0')}`,
  lead: 'trip',
  dir: 'to_main',
  type: 'TASK',
  text: 'Out of my lane.',
  ...over,
})
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const fileDb = () => {
  const d = mkdtempSync(join(tmpdir(), 'hl-'))
  dirs.push(d)
  return join(d, 'h.sqlite')
}
const fill = (l: HandoffLedger, count: number, when: number) => {
  for (let i = 0; i < count; i++) expect(l.record(row({ at: when + i }), { timezone: ZONE }).ok).toBe(true)
}

describe("the daily count is a warning in the owner's timezone, never a block", () => {
  const warned = (v: ReturnType<HandoffLedger['record']>) => (v.ok ? (v.warn ?? '') : 'REFUSED')

  test('the 21st hand-off of the day is recorded with a warning; after local midnight there is none', () => {
    const l = new HandoffLedger(new Database(':memory:'))
    fill(l, HANDOFF_DAILY_LIMIT, at('2026-11-04T01:00:00Z')) // 20:00 on the 3rd, local
    const over = l.record(row({ at: at('2026-11-04T04:30:00Z') }), { timezone: ZONE }) // 23:30 local
    expect(over.ok).toBe(true)
    expect(warned(over)).toContain('hand-off 21 today')
    // ten minutes past local midnight: a new day, no warning
    expect(warned(l.record(row({ at: at('2026-11-04T05:10:00Z') }), { timezone: ZONE }))).toBe('')
  })
})

describe('numbered jobs', () => {
  const T0 = at('2026-11-04T08:00:00Z')
  const task = (l: HandoffLedger, when: number) => l.record(row({ dir: 'to_lead', at: when }), { timezone: ZONE })
  const answer = (l: HandoffLedger, when: number, num?: number) =>
    l.record(row({ dir: 'to_main', type: 'RESULT', at: when, ...(num === undefined ? {} : { num }) }), {
      timezone: ZONE,
    })
  const openNums = (db: Database) =>
    (db.query('SELECT num FROM handoffs WHERE open = 1 ORDER BY num').all() as Array<{ num: number }>).map((r) => r.num)

  test('an answer with a number closes that job only; without one it closes the oldest', () => {
    const db = new Database(':memory:')
    const l = new HandoffLedger(db)
    for (let i = 0; i < 3; i++) task(l, T0 + i)
    expect(answer(l, T0 + 10, 2).ok).toBe(true)
    expect(openNums(db)).toEqual([1, 3])
    expect(answer(l, T0 + 11).ok).toBe(true) // no number: the oldest still open, job 1
    expect(openNums(db)).toEqual([3])
    const twice = answer(l, T0 + 12, 2)
    expect(twice.ok ? '' : twice.why).toContain('Job 2 is not open')
    expect(openNums(db)).toEqual([3])
  })

  test('a late answer is always taken, however old the job is', () => {
    const db = new Database(':memory:')
    const l = new HandoffLedger(db)
    task(l, T0)
    const later = T0 + 40 * 24 * 3600_000 // forty days on
    expect(answer(l, later, 1).ok).toBe(true)
    expect(openNums(db)).toEqual([])
    // and without a number, after another new TASK was handed over two days later (it used to close the first one for good)
    const l2 = new HandoffLedger(new Database(':memory:'))
    task(l2, T0)
    task(l2, T0 + 2 * 24 * 3600_000)
    expect(answer(l2, T0 + 2 * 24 * 3600_000 + 1).ok).toBe(true)
  })

  test('a TASK older than a day does not count against the open limit but can still be answered', () => {
    const db = new Database(':memory:')
    const l = new HandoffLedger(db)
    for (let i = 0; i < 3; i++) task(l, T0 + i)
    const day2 = T0 + 25 * 3600_000
    expect(task(l, day2).ok).toBe(true)
    expect(answer(l, day2 + 1, 1).ok).toBe(true)
  })
})

describe('the ledger lives in the file', () => {
  test('after a restart the spent budget and the open TASKs are still spent', () => {
    const path = fileDb()
    const first = new Database(path)
    const a = new HandoffLedger(first)
    for (let i = 0; i < 3; i++)
      expect(a.record(row({ dir: 'to_lead', at: at('2026-11-04T08:00:00Z') + i }), { timezone: ZONE }).ok).toBe(true)
    fill(a, HANDOFF_DAILY_LIMIT, at('2026-11-04T09:00:00Z'))
    first.close()
    const b = new HandoffLedger(new Database(path))
    const open = b.record(row({ dir: 'to_lead', at: at('2026-11-04T10:00:00Z') }), { timezone: ZONE })
    expect(open.ok ? '' : open.why).toContain('3 open TASKs')
    const spent = b.record(row({ at: at('2026-11-04T10:00:00Z') }), { timezone: ZONE })
    expect(spent.ok && spent.warn).toContain('hand-off 21 today')
  })
})

describe('job numbers outlive the pruned history', () => {
  test('a delayed repeat answer cannot close a new job after pruning', () => {
    const ledger = new HandoffLedger(new Database(':memory:'))
    const first = row({ dir: 'to_lead', at: 1000 })
    const reply = row({ dir: 'to_main', type: 'RESULT', num: 1, at: 2000 })
    expect(ledger.record(first).ok).toBe(true)
    expect(ledger.record(reply).ok).toBe(true)
    for (const item of [first, reply]) expect(ledger.markDelivered(item.id, item.at)).toBe(true)
    const later = 16 * 24 * 3600_000
    ledger.prune(later)
    expect(ledger.record(row({ dir: 'to_lead', at: later })).ok).toBe(true)
    const repeat = ledger.record(row({ type: 'RESULT', num: 1, at: later + 1 }))
    expect({ accepted: repeat.ok, open: ledger.openLeads() }).toEqual({ accepted: false, open: ['trip'] })
  })
})
