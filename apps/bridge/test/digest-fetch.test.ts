// #2064: a quiet-window digest line names each held event by id, and the agent can fetch every one with inbox_raw, also when
// the relay's own row is gone (a work passthrough row is deleted once the Mac acks the digest).
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type NormalizedEventT, newId, wrapExternal } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { PRUNE_EVERY_MS } from '../src/bridge.ts'
import {
  CLOCK_SKEW_MS,
  COPY_PREFIX,
  COPY_RENDER_MAX_CHARS,
  type DigestCopy,
  findDigestCopy,
  keepDigestEvents,
  pruneDigestCopies,
  renderDigestCopy,
  WORK_TTL_MS,
} from '../src/digest-copies.ts'
import { hookDigestNotification } from '../src/notify.ts'
import { RelayHttpError } from '../src/relay-http.ts'
import { advanceSteps, type Harness, startHarness, waitFor } from './helpers.ts'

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

describe('digest lines carry the event id', () => {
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

  test('the kept copy holds the full text (#2060) when the event had one', async () => {
    h = await startHarness()
    const long = `Held body start ${'word '.repeat(500)}held body end`
    const e = ev(1, { work: true, body: long })
    h.relay.sendToBridge(digest([e]))
    await h.waitNotes(1)
    const res = await h.bridge.callTool('inbox_raw', { event_id: e.id })
    expect(res.isError).toBeFalsy()
    expect(text(res)).toContain('held body end')
  })

  test('when a work copy could not be kept, the line says it can no longer be fetched instead of giving an id', () => {
    const e = ev(1, { work: true })
    const n = hookDigestNotification({
      thread: { id: 'inbox', name: 'Inbox' },
      frame: { v: 1, id: newId('e'), ts: e.ts, ...digest([e]) } as never,
      kept: new Set(),
    })
    expect(n.content).toContain('(can no longer be fetched)')
    expect(n.content).not.toContain(e.id)
  })

  test('an old-shape digest (no kept set, relay notes included) still renders, one line each', () => {
    const note = ev(9, {
      dedup_key: 'system:digest_more:1',
      title: '+3 more low-priority items',
      actor: { name: 'Talos' },
    })
    const n = hookDigestNotification({
      thread: { id: 'inbox', name: 'Inbox' },
      frame: { v: 1, id: newId('e'), ts: note.ts, ...digest([ev(1), note]) } as never,
    })
    expect(n.content.split('\n').filter((l) => l.includes('slack.dm'))).toHaveLength(2)
    expect(n.content).not.toContain(note.id)
  })

  test('200 events with the longest titles stay within the digest byte budget and keep every id', () => {
    const events = Array.from({ length: 200 }, (_, i) =>
      ev(i, { title: 'T'.repeat(200), actor: { name: 'a'.repeat(120) } }),
    )
    const n = hookDigestNotification({
      thread: { id: 'inbox', name: 'Inbox' },
      frame: { v: 1, id: newId('e'), ts: events[0]?.ts, ...digest(events) } as never,
    })
    expect(Buffer.byteLength(n.content)).toBeLessThan(200 * 340 + 2000)
    for (const e of events) expect(n.content).toContain(e.id)
  })

  test('copies are kept per id, and only the relay notes are skipped', () => {
    const store = new Map<string, string>()
    const kv = {
      kvGet: (k: string) => store.get(k),
      kvSet: (k: string, v: string) => void store.set(k, v),
      kvDelete: (k: string) => void store.delete(k),
      kvKeys: (p: string) => [...store.keys()].filter((k) => k.startsWith(p)),
    }
    const a = ev(1)
    const note = ev(2, { dedup_key: 'system:x' })
    expect([...keepDigestEvents(kv, 1000, [a, note] as never)]).toEqual([a.id])
  })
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

  test('pruneDigestCopies deletes an expired work copy with no new digest, and keeps a live owner copy', () => {
    const kv = mapKv()
    const w = ev(1, { work: true }) as never as NormalizedEventT
    const o = ev(2) as never as NormalizedEventT
    keepDigestEvents(kv, T0, [w, o])
    pruneDigestCopies(kv, T0 + 17 * HOUR - 60_000) // an hourly sweep is not due, this one runs anyway
    expect(kv.m.has(keyOf(w.id))).toBe(true)
    pruneDigestCopies(kv, T0 + 17 * HOUR)
    expect(kv.m.has(keyOf(w.id))).toBe(false)
    expect(kv.m.has(keyOf(o.id))).toBe(true)
  })

  test('a work copy lives 24 h at most: its life plus the gap between the bridge cleanups', () => {
    expect(WORK_TTL_MS + PRUNE_EVERY_MS).toBeLessThanOrEqual(24 * HOUR)
  })

  test("the bridge's own cleanup deletes an expired work copy when the poll runs it", async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await startHarness({ clock })
    h = hh
    const e = ev(1, { work: true })
    hh.relay.sendToBridge(digest([e]))
    await advanceSteps(clock, 3_000, 3_000, hh.bridge.client) // the inbound settle timer runs on the fake clock
    await hh.waitNotes(1)
    const key = keyOf(e.id)
    expect(hh.bridge.ctx.store.kvGet(key)).toBeDefined()
    clock.set(clock.now() + WORK_TTL_MS + 1000) // past the copy's life and past PRUNE_EVERY_MS
    expect(hh.bridge.ctx.store.kvGet(key)).toBeDefined() // nothing has swept yet
    await advanceSteps(clock, 20_000, 20_000, hh.bridge.client) // a short step fires the poll, which runs prune()
    await waitFor(() => hh.bridge.ctx.store.kvGet(key) === undefined, t(10_000), 'the cleanup to delete the work copy')
  })
})

// Review round 1 of #2064.
describe('digest copies: review fixes', () => {
  const HOUR = 3600_000
  const T0 = 1_800_000_000_000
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

  test('R1-2: a clock set back 72 h expires a work copy: it is not returned and is deleted', () => {
    const kv = mapKv()
    const w = ev(1, { work: true }) as never as NormalizedEventT
    keepDigestEvents(kv, T0, [w])
    expect(findDigestCopy(kv, T0 - 72 * HOUR, w.id)).toBeUndefined()
    expect(kv.m.has(`${COPY_PREFIX}${w.id}`)).toBe(false)
  })

  test('R2-1: a clock stepped back a few seconds keeps the copy; past the skew allowance it goes', () => {
    const kv = mapKv()
    const w = ev(1, { work: true }) as never as NormalizedEventT
    keepDigestEvents(kv, T0, [w])
    expect(findDigestCopy(kv, T0 - 2000, w.id)?.id).toBe(w.id)
    pruneDigestCopies(kv, T0 - 2000)
    expect(kv.m.has(`${COPY_PREFIX}${w.id}`)).toBe(true)
    expect(findDigestCopy(kv, T0 - CLOCK_SKEW_MS - 1000, w.id)).toBeUndefined()
  })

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

  test('R2-2: a full body with a 2,000-character link comes back whole', () => {
    const body = `${'word '.repeat(880)}BODY-END`
    const copy = {
      ...(ev(1) as never as DigestCopy),
      title: 't'.repeat(200),
      url: `https://example.com/${'p'.repeat(1975)}`,
      body,
    }
    const out = wrapExternal(renderDigestCopy(copy), { source: 'x', maxChars: COPY_RENDER_MAX_CHARS })
    expect(out).toContain('BODY-END')
  })

  test('R1-2: the sweep deletes a copy whose time is ahead of the clock', () => {
    const kv = mapKv()
    const w = ev(1, { work: true }) as never as NormalizedEventT
    keepDigestEvents(kv, T0, [w])
    pruneDigestCopies(kv, T0 - 72 * HOUR)
    expect(kv.m.has(`${COPY_PREFIX}${w.id}`)).toBe(false)
  })

  test('R1-2: the bridge runs its cleanup when the clock goes back, and the work copy goes', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await startHarness({ clock })
    h = hh
    const e = ev(1, { work: true })
    hh.relay.sendToBridge(digest([e]))
    await advanceSteps(clock, 3_000, 3_000, hh.bridge.client)
    await hh.waitNotes(1)
    const key = `${COPY_PREFIX}${e.id}`
    expect(hh.bridge.ctx.store.kvGet(key)).toBeDefined()
    clock.set(clock.now() - 72 * HOUR) // a timer set on the old time does not fire, so the test polls itself
    await hh.bridge.poll()
    expect(hh.bridge.ctx.store.kvGet(key)).toBeUndefined()
  })

  test('R1-3: a 4,400-character body with newlines comes back whole from inbox_raw, with its labelled header', async () => {
    h = await startHarness()
    const body = `${'a line of the message\n'.repeat(195)}${'x'.repeat(100)} FINAL-WORD`
    expect(body.length).toBeGreaterThan(4350)
    expect(body.length).toBeLessThan(4500)
    const e = ev(1, {
      work: true,
      body,
      url: 'https://example.com/thread/1',
      actor: { name: 'sam', email: 'sam@example.com' },
    })
    h.relay.sendToBridge(digest([e]))
    await h.waitNotes(1)
    const res = await h.bridge.callTool('inbox_raw', { event_id: e.id })
    expect(res.isError).toBeFalsy()
    const out = text(res)
    expect(out).toContain('FINAL-WORD')
    expect(out).toContain('Title: Held title 1')
    expect(out).toContain('From: sam')
    expect(out).toContain('Link: https://example.com/thread/1')
    expect(out).not.toContain('\\n') // newlines are not JSON-escaped
  })

  test('R1-3: with no body the summary is shown', async () => {
    h = await startHarness()
    const e = ev(1, { work: true })
    h.relay.sendToBridge(digest([e]))
    await h.waitNotes(1)
    expect(text(await h.bridge.callTool('inbox_raw', { event_id: e.id }))).toContain('Held summary 1')
  })

  test('R1-4: when the relay answers 500 inbox_raw reports the error, not the copy', async () => {
    h = await startHarness()
    const e = ev(1, { work: true })
    h.relay.sendToBridge(digest([e]))
    await h.waitNotes(1)
    // biome-ignore lint/suspicious/noExplicitAny: a test stub on the relay client
    ;(h.bridge.ctx.http as any).getRaw = async () => {
      throw new RelayHttpError(500, 'raw payload fetch failed: 500')
    }
    const res = await h.bridge.callTool('inbox_raw', { event_id: e.id })
    expect(res.isError).toBe(true)
    expect(text(res)).toContain('500')
    expect(text(res)).not.toContain('Held summary 1')
  })

  test('R1-5: a failing sweep of the copies does not stop the rest of the cleanup, and the other way round', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await startHarness({ clock })
    h = hh
    const store = hh.bridge.ctx.store
    let later = 0
    const orig = store.pruneOld.bind(store)
    store.pruneOld = (...a: Parameters<typeof orig>) => {
      later++
      return orig(...a)
    }
    const kvKeys = store.kvKeys.bind(store)
    store.kvKeys = (p: string) => {
      if (p === COPY_PREFIX) throw new Error('disk trouble')
      return kvKeys(p)
    }
    clock.set(clock.now() + 7 * HOUR)
    await hh.bridge.poll()
    expect(later).toBeGreaterThan(0) // the cleanup reached pruneOld after the copy sweep failed
    store.kvKeys = kvKeys
    store.pruneSeen = () => {
      throw new Error('seen trouble')
    }
    const e = ev(2, { work: true })
    keepDigestEvents(store, clock.now(), [e as never as NormalizedEventT])
    clock.set(clock.now() + 18 * HOUR)
    await hh.bridge.poll()
    expect(store.kvGet(`${COPY_PREFIX}${e.id}`)).toBeUndefined() // the copy sweep ran although pruneSeen throws
  })

  test('R1-6: a work copy lives 17 h, leaving room for the poll interval', () => {
    expect(WORK_TTL_MS).toBe(17 * HOUR)
  })
})
