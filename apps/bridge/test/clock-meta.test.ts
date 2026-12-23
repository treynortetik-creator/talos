import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { ChannelMeta, type MessageT } from '@talos-app/protocol'
import { localTime, systemZone } from '../src/clock-meta.ts'
import { HistoryStore } from '../src/history-store.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

describe('localTime', () => {
  test('a zone with daylight saving changes offset across the switch (New York, 2026-03-08)', () => {
    expect(localTime('2026-03-08T06:59:59.000Z', 'America/New_York')).toBe('2026-03-08T01:59:59-05:00')
    expect(localTime('2026-03-08T07:00:00.000Z', 'America/New_York')).toBe('2026-03-08T03:00:00-04:00')
    expect(localTime('2026-11-01T05:59:59.000Z', 'America/New_York')).toBe('2026-11-01T01:59:59-04:00')
    expect(localTime('2026-11-01T06:00:00.000Z', 'America/New_York')).toBe('2026-11-01T01:00:00-05:00')
  })
  test('an unset or unknown zone falls back to the Mac zone, not to nothing', () => {
    const want = localTime('2026-11-04T07:00:00.000Z', systemZone())
    expect(want).toMatch(/^2026-11-0[345]T\d\d:\d\d:00[+-]\d\d:\d\d$/)
    expect(localTime('2026-11-04T07:00:00.000Z', undefined)).toBe(want)
    expect(localTime('2026-11-04T07:00:00.000Z', '')).toBe(want)
    expect(localTime('2026-11-04T07:00:00.000Z', 'Not/AZone')).toBe(want)
  })
})

let h: Harness
afterEach(async () => h?.stop())

const iso = (ms: number) => new Date(ms).toISOString()

describe('the clock on a real inbound message', () => {
  test('timezone set: local_time in that zone; the first message in a thread has no since_last', async () => {
    h = await startHarness({ config: (c) => ({ ...c, timezone: 'Pacific/Honolulu' }) })
    const ts = iso(Date.now())
    await h.app.sendMessage('general', 'first', { ts })
    await h.waitNotes(1)
    const m = h.notes[0]?.meta ?? {}
    expect(m.ts).toBe(ts)
    expect(m.local_time).toBe(localTime(ts, 'Pacific/Honolulu') as string)
    expect(m.local_time).toMatch(/-10:00$/)
    expect(m.since_last).toBeUndefined()
    ChannelMeta.parse(h.notes[0]?.meta)
  })

  test('a second message in the same thread carries the gap; the other thread starts fresh', async () => {
    h = await startHarness({ config: (c) => ({ ...c, timezone: 'UTC' }) })
    const t0 = Date.now() - 10 * 60_000
    await h.app.sendMessage('general', 'one', { ts: iso(t0) })
    await h.waitNotes(1)
    await h.app.sendMessage('general', 'two', { ts: iso(t0 + 4 * 60_000) })
    await h.waitNotes(2)
    expect(h.notes[1]?.meta.since_last).toBe('4m')
    expect(h.notes[1]?.meta.local_time).toMatch(/\+00:00$/)
    await h.app.sendMessage('inbox', 'elsewhere', { ts: iso(t0 + 5 * 60_000) })
    await h.waitNotes(3)
    expect(h.notes[2]?.meta.thread_id).toBe('inbox')
    expect(h.notes[2]?.meta.since_last).toBeUndefined()
  })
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
