// gate-reads: apps/bridge/src/digest-copies.ts
// #2064: the digest frame carries the full text (#2060) of a work (passthrough) event, because the relay deletes that row once the
// Mac acks the digest and the Mac's copy is then the only one. Owner rows can still be fetched, so they keep it off. The on-demand
// `GET /bridge/digest` and the apps never get it.
import { MAX_FRAME_BYTES, newId } from '@talos-app/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { findDigestCopy, keepDigestEvents, renderDigestCopy } from '../../../bridge/src/digest-copies.ts'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { planDigest } from '../../src/hooks/digest.ts'
import type { EventRow } from '../../src/hooks/types.ts'
import { setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const BODY_MAX = 4500
const row = (i: number, passthrough: 0 | 1, body: string, priority: 'high' | 'normal' | 'low' = 'normal'): EventRow => {
  const id = newId('e')
  const event = {
    id,
    source: 'slack',
    connection: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
    kind: 'slack.dm',
    title: `Event ${i}`.padEnd(200, 't'),
    summary: 's'.repeat(280),
    body,
    body_info: { full_at: 'Slack, the full place', cut_at: 4000 },
    url: `https://example.com/${'p'.repeat(600)}`,
    actor: { name: 'a'.repeat(120) },
    ts: new Date(1_800_000_000_000).toISOString(),
    thread: 'inbox',
    work: passthrough === 1,
    priority,
    dedup_key: `slack:${i}:${'d'.repeat(200)}`,
  }
  return {
    event_id: id,
    conn_id: 'cn_AAAAAAAAAAAAAAAAAAAAAA',
    integration: 'slack',
    thread: 'inbox',
    priority,
    work: passthrough,
    passthrough,
    ts: event.ts,
    event_json: JSON.stringify(event),
    created_at: i,
  } as unknown as EventRow
}
const win = { start: 0, end: 1 }

describe('digest frame body', () => {
  it('a passthrough row keeps its body in the frame; an owner row does not', () => {
    const s = setup()
    const rows = [row(1, 1, 'WORK-BODY'), row(2, 0, 'OWNER-BODY')]
    const { events } = planDigest(s.rt, rows, win, 'covered', true).body
    expect(events[0]?.body).toBe('WORK-BODY')
    expect(events[1]?.body).toBeUndefined()
    expect(events[0]?.body_info).toEqual({ full_at: 'Slack, the full place', cut_at: 4000 }) // it goes where the body goes
    expect(events[1]?.body_info).toBeUndefined()
  })

  it('the real frame body reaches the bridge copy whole', () => {
    const s = setup()
    const long = `${'line of text\n'.repeat(330)}LAST-WORD` // 4,300 characters
    const r = row(1, 1, long)
    const { events } = planDigest(s.rt, [r], win, 'covered', true).body
    const wire = JSON.parse(JSON.stringify(events)) // what the Mac parses
    const store = new Map<string, string>()
    const kv = {
      kvGet: (k: string) => store.get(k),
      kvSet: (k: string, v: string) => void store.set(k, v),
      kvDelete: (k: string) => void store.delete(k),
      kvKeys: (p: string) => [...store.keys()].filter((k) => k.startsWith(p)),
    }
    const now = 1_800_000_000_000
    expect(keepDigestEvents(kv, now, wire).has(r.event_id)).toBe(true)
    const copy = findDigestCopy(kv, now + 1, r.event_id)
    expect(copy?.body).toBe(long)
    expect(renderDigestCopy(copy as never)).toContain('LAST-WORD') // what inbox_raw returns
  })

  it('at the largest bodies the digest stays under the frame limit and the overflow goes to "+N more"', () => {
    const s = setup()
    const rows = Array.from({ length: 100 }, (_, i) => row(i, 1, 'x'.repeat(BODY_MAX)))
    const body = planDigest(s.rt, rows, win, 'covered', true).body
    const f = { v: 1, type: 'hook.digest', id: newId('e'), ts: new Date().toISOString(), ...body }
    expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThan(MAX_FRAME_BYTES - 8 * 1024)
    expect(body.events.at(-1)?.title).toMatch(/^\+\d+ more/)
    const listed = body.events.length - 1
    expect(listed).toBeLessThan(100)
    expect(listed).toBeGreaterThan(20)
    expect(body.events.slice(0, listed).every((e) => e.body?.length === BODY_MAX)).toBe(true)
  })
})
