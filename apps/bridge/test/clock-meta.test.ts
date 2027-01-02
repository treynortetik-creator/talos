import { describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { localTime } from '../src/clock-meta.ts'
import { doneCardWaits } from '../src/done-note.ts'
import { writeJsonAtomic } from '../src/fsutil.ts'
import { HistoryStore } from '../src/history-store.ts'
import { tempHome } from './helpers.ts'

test('a zone with daylight saving changes offset across the switch (New York, 2026-03-08)', () => {
  expect(localTime('2026-03-08T06:59:59.000Z', 'America/New_York')).toBe('2026-03-08T01:59:59-05:00')
  expect(localTime('2026-03-08T07:00:00.000Z', 'America/New_York')).toBe('2026-03-08T03:00:00-04:00')
  expect(localTime('2026-11-01T05:59:59.000Z', 'America/New_York')).toBe('2026-11-01T01:59:59-04:00')
  expect(localTime('2026-11-01T06:00:00.000Z', 'America/New_York')).toBe('2026-11-01T01:00:00-05:00')
})

const row = (over: Partial<MessageT> & { id: string; created_at: string }): MessageT =>
  ({
    thread_id: 'general',
    author: 'owner',
    kind: 'text',
    text: 'hi',
    format: 'plain',
    attachments: [],
    via: 'app',
    ...over,
  }) as MessageT

describe('previousOwnerAt (the real store)', () => {
  const T = (min: number) => new Date(Date.parse('2026-11-04T12:00:00.000Z') + min * 60_000).toISOString()
  const fresh = () => new HistoryStore(join(tempHome(), 'h.sqlite'))

  test("an agent row and a share row between do not count: it measures from the owner's own last message", () => {
    const s = fresh()
    s.addMessage(row({ id: 'o1', created_at: T(0) }))
    s.addMessage(row({ id: 'a1', created_at: T(5), author: 'agent' }))
    s.addMessage(
      row({ id: 'sh1', created_at: T(6), via: 'share', text: 'look', share_content: { url: 'https://x.test/' } }),
    )
    s.addMessage(
      row({ id: 'sh2', created_at: T(7), via: 'app', text: '  ', share_content: { url: 'https://x.test/' } }),
    )
    expect(s.previousOwnerAt('general', T(10))).toBe(T(0))
  })
})

test('notices start on the last owner row, even after 3,000 scheduled posts', () => {
  const s = new HistoryStore(':memory:')
  const created_at = new Date(0).toISOString()
  const post = (id: string, over: Partial<MessageT> = {}) => s.addMessage(row({ id, created_at, ...over }))
  post('first', { author: 'agent' })
  post('start')
  s.addImported([row({ id: 'copy', created_at, imported: true })], created_at)
  post('share', { via: 'share' })
  post('other', { thread_id: 'inbox' })
  for (let i = 0; i < 3000; i++) post(String(i), { author: 'agent' })
  post('next')
  for (const id of ['first', 'start', 'other', '2999', 'next']) s.kvSet(`agent_later:${id}`, id)
  expect(s.noticesBefore('general', 'start')).toEqual(['first'])
  const query = spyOn(s.db, 'query')
  expect(s.noticesBefore('general', 'next')).toEqual(['start', '2999'])
  const sql = query.mock.calls[0]?.[0]
  query.mockRestore()
  const plan = s.db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all()
  const steps = plan.map((r) => r.detail)
  expect(steps).toContainEqual(expect.stringMatching(/SEARCH n .*ord>\? AND ord<\?/))
  expect(steps).toContainEqual(expect.stringMatching(/SEARCH k .*key=\?/))
  post('later')
  expect(s.noticesBefore('general', 'next')).toEqual(['start', '2999'])
  expect(s.noticesBefore('general', 'later')).toEqual(['next'])
  s.db.exec("UPDATE messages SET json = '{' WHERE id = 'share'")
  expect(s.noticesBefore('general', 'next')).toEqual(['start', '2999'])
  s.close()
})

test('a card carried out while Talos restarts is told at once when the cut work goes on by itself, else later', () => {
  const home = tempHome()
  const clock = fakeClock()
  const threads = [{ id: 'trip', session: 'dedicated' }]
  const config = { threads, default_thread: 'general', dedicated: { enabled: true } }
  const ctx = { clock, env: {}, mod: { liveState: () => undefined }, paths: { home }, config: { config } }
  const told = (thread_id: string, state: string, goes_on: boolean, main?: object) => {
    writeJsonAtomic(join(home, 'run', 'main-sdk-turn'), { at: clock.now(), stopped: true, ...main })
    const entry = { state, session_id: null, tmux: 't-trip', pane_pid: 0, cwd: '/', error: null }
    const cut_turn = { at: clock.iso(), goes_on }
    const supervisor = { pid: 1, heartbeat_at: '2026-01-01T00:00:00.000Z' }
    writeJsonAtomic(join(home, 'workers.json'), { v: 1, supervisor, threads: { trip: { ...entry, cut_turn } } })
    return !doneCardWaits(ctx as never, { thread_id, resolution: { action: 'primary' } } as never)
  }
  expect([told('trip', 'parked', true), told('trip', 'busy', false)]).toEqual([true, true])
  expect([told('trip', 'parked', false), told('general', 'off', false)]).toEqual([false, false])
  expect(told('general', 'off', false, { stopped: false })).toBe(true) // Main
})
