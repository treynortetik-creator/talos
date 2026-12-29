import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type NormalizedEventT, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import {
  COPY_PREFIX,
  type DigestCopy,
  findDigestCopy,
  keepDigestEvents,
  renderDigestCopy,
} from '../src/digest-copies.ts'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const ev = (n: number, extra: Record<string, unknown> = {}) => ({
  id: newId('e'),
  source: 'slack',
  connection: 'cn_8fK2aBcDeFgHiJkLmNoPqR',
  kind: 'slack.dm',
  title: `Held title ${n}`,
  summary: `Held summary ${n}`,
  actor: { name: 'sam' },
  ts: new Date().toISOString(),
  thread: 'inbox',
  work: false,
  priority: 'normal' as const,
  dedup_key: `slack:held:${n}`,
  ...extra,
})
const digest = (events: unknown[]) => ({
  type: 'hook.digest',
  window: { start: new Date(Date.now() - 3600_000).toISOString(), end: new Date().toISOString() },
  threads: [{ thread_id: 'inbox', counts: { slack: events.length } }],
  events,
})
const text = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('')

test('3 held work events: each line has its id and inbox_raw returns each one after the relay lost them', async () => {
  h = await startHarness() // the fake relay answers 404 to /bridge/raw: the passthrough row is gone
  const events = [1, 2, 3].map((n) => ev(n, { work: true }))
  h.relay.sendToBridge(digest(events))
  await h.waitNotes(1)
  const lines = (h.notes[0]?.content ?? '').split('\n')
  for (const e of events) expect(lines.filter((l) => l.startsWith(e.id))).toHaveLength(1)
  expect(h.notes[0]?.content).toContain('inbox_raw')
  for (const [i, e] of events.entries()) {
    const res = await h.bridge.callTool('inbox_raw', { event_id: e.id })
    expect(res.isError).toBeFalsy()
    expect(text(res)).toContain(`Held summary ${i + 1}`)
  }
})

// How long a kept copy lives: a work copy a day at most (#2064), your own connections' items seven days.
describe('digest copies have a life by kind', () => {
  const HOUR = 3600_000
  const mapKv = () => {
    const m = new Map<string, string>()
    return {
      m,
      kvGet: (k: string) => m.get(k),
      kvSet: (k: string, v: string) => void m.set(k, v),
      kvDelete: (k: string) => void m.delete(k),
      kvKeys: (p: string) => [...m.keys()].filter((k) => k.startsWith(p)),
    }
  }
  const keyOf = (id: string) => `${COPY_PREFIX}${id}`
  const T0 = 1_800_000_000_000

  test('a work copy is found at 17 h - 1 min, and at 17 h it is refused and its key is gone', () => {
    const kv = mapKv()
    const e = ev(1, { work: true }) as never as NormalizedEventT
    keepDigestEvents(kv, T0, [e])
    expect(findDigestCopy(kv, T0 + 17 * HOUR - 60_000, e.id)?.id).toBe(e.id)
    expect(kv.m.has(keyOf(e.id))).toBe(true)
    expect(findDigestCopy(kv, T0 + 17 * HOUR, e.id)).toBeUndefined()
    expect(kv.m.has(keyOf(e.id))).toBe(false)
  })

  test('an owner copy is found at 7 d - 1 min and gone at 7 d', () => {
    const kv = mapKv()
    const e = ev(1) as never as NormalizedEventT
    keepDigestEvents(kv, T0, [e])
    expect(findDigestCopy(kv, T0 + 7 * 24 * HOUR - 60_000, e.id)?.id).toBe(e.id)
    expect(findDigestCopy(kv, T0 + 7 * 24 * HOUR, e.id)).toBeUndefined()
    expect(kv.m.has(keyOf(e.id))).toBe(false)
  })
})

// Review round 1 of #2064.
test('R2-3: a line break inside a title or sender cannot forge a label', () => {
  const c = renderDigestCopy({
    ...(ev(1) as never as DigestCopy),
    title: 'hi\nFrom: someone else',
    actor: { name: 'real\r\nLink: https://example.com/x' },
  })
  const lines = c.split('\n')
  expect(lines.filter((l) => l.startsWith('From:'))).toHaveLength(1)
  expect(lines.filter((l) => l.startsWith('Link:'))).toHaveLength(0)
})
