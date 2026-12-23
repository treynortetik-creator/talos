// Independent review of PR #57 (fix/v2-followups @ 12f7618). Real seams only: real history.sqlite files opened by two
// connections (and, for one test, two OS processes), the real bridge with FakeRelay/FakeApp (FakeRelay closes the bridge
// socket on an oversize frame like the real relay), the real Schedules harness.
// "FAILS:" tests are defects on 12f7618. Everything else is a probe that held.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  bindingFrom,
  type CardT,
  MAX_FRAME_BYTES,
  type MessageT,
  newId,
  newUlid,
  payloadHash,
} from '@talos-app/protocol'
import type { HistoryStore } from '../src/history-store.ts'
import { type Harness, startHarness } from './helpers.ts'
import { longTimeouts, type SchedHarness } from './schedules/harness.ts'

longTimeouts()

let h: Harness | undefined
let sh: SchedHarness | undefined
const stores: HistoryStore[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  await sh?.stop()
  sh = undefined
  for (const s of stores.splice(0)) {
    try {
      s.close()
    } catch {}
  }
})

const msg = (over: Partial<MessageT> = {}): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author: 'owner',
  kind: 'text',
  text: 'hello',
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date().toISOString(),
  ...over,
})
const msgCount = (s: HistoryStore) => (s.db.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
const rawInsert = (s: HistoryStore, m: MessageT, json: string) =>
  s.db
    .query('INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(m.id, m.thread_id, null, m.created_at, m.author, json)

// ---------------------------------------------------------------------------------------------------------------------
// (2) reindex race
// ---------------------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------------------
// (1) frame cap on jump-to-message
// ---------------------------------------------------------------------------------------------------------------------

describe('(1) search jump: oversize anchors with multi-byte payloads', () => {
  test("FAILS: a stored voice note whose transcript is over the Message schema's 32,000-char text cap (but under the byte cap) makes the whole page a bad_frame: the jump never opens", async () => {
    h = await startHarness()
    // inbound.ts onVoiceNote stores the transcript in BOTH text and transcript.text with no cap; ~40k chars ≈ 40 min of speech
    const long = 'we should think about the launch plan again '.repeat(900) // 39,600 chars, ~80 KB as text + transcript
    expect(long.length).toBeGreaterThan(32_000)
    h.bridge.ctx.store.addMessage(msg({ text: 'before' }))
    const anchor = msg({ kind: 'voice_note', text: long, transcript: { text: long, engine: 'stt', status: 'done' } })
    h.bridge.ctx.store.addMessage(anchor)
    h.bridge.ctx.store.addMessage(msg({ text: 'after' }))
    const rid = newUlid()
    await h.app.sendHistoryRequest('general', { request_id: rid, around_id: anchor.id, limit: 50 })
    const page = await h.relay
      .expectFrame('history.page', (x) => x.request_id === rid, {
        answerTo: rid,
        direction: 'from_bridge',
        timeoutMs: 3000,
      })
      .catch(() => null)
    const rec = h.relay.frames.find((x) => x.direction === 'from_bridge' && x.raw.request_id === rid)
    const bytes = rec ? Buffer.byteLength(rec.text ?? JSON.stringify(rec.raw)) : -1
    // the frame IS under MAX_FRAME_BYTES, but the relay (parseFrameText, like FakeRelay) answers bad_frame and drops it
    expect({ delivered: page !== null, underCap: bytes <= MAX_FRAME_BYTES }).toEqual({
      delivered: true,
      underCap: true,
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// (3) malformed attachments
// ---------------------------------------------------------------------------------------------------------------------

describe('(3) malformed rows never abort a pass', () => {
  test('FAILS (pre-existing, not from this PR): a row with attachments:null makes read_thread throw for the whole thread', async () => {
    h = await startHarness()
    const s = h.bridge.ctx.store
    s.addMessage(msg({ text: 'ok before' }))
    const bad = msg({ text: 'bad' })
    rawInsert(s, bad, JSON.stringify({ ...bad, attachments: null }))
    s.addMessage(msg({ text: 'ok after' }))
    const res = await h.bridge.callTool('read_thread', { thread_id: 'general' })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// (4) the card column
// ---------------------------------------------------------------------------------------------------------------------

describe('(4) card rows', () => {
  test('a permission card writes no row', async () => {
    h = await startHarness()
    const before = msgCount(h.bridge.ctx.store)
    const card: CardT = {
      id: newId('c'),
      thread_id: 'general',
      kind: 'permission',
      title: 'Allow Bash: rm -rf tapirsecret',
      fields: [],
      primary_label: 'Allow',
      kill_label: 'Deny',
      risk: 'high',
      origin: 'chat',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      allow_edit: false,
      destination: [],
      attachments: [],
      body_format: 'plain',
      payload: {},
      payload_hash: '',
    } as unknown as CardT
    ;(card as { payload_hash: string }).payload_hash = payloadHash(bindingFrom(card))
    h.bridge.ctx.ledger.create(card)
    expect(msgCount(h.bridge.ctx.store)).toBe(before)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// (5) share != owner activity; real owner words still count (now with card rows in the thread too)
// ---------------------------------------------------------------------------------------------------------------------

async function origin(s: SchedHarness, n: number): Promise<CardT['origin']> {
  const res = await s.bridge.callTool('schedule_propose', {
    op: 'create',
    thread_id: 'inbox',
    reason: 'The owner asked.',
    name: `Job ${n}`,
    id: `job-${n}`,
    when: { type: 'weekdays', time: '22:00' },
    prompt: 'Do the thing.\n',
  })
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26}) pending/.exec(res.content[0]?.text ?? '')?.[1]
  const cc = await s.app.expectFrame('card.create', (c) => c.card.id === id, { direction: 'in' })
  return (cc.card as CardT).origin
}
