// gate-reads: packages/protocol/fixtures/frames/*
// The turn push frame (turn-push.ts): bridge to relay only, its fixture parses, and it is read tolerantly (any outcome, a newer field).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asReplyOutcome, parseFrame, ReplyFrame, TURN_PUSH_FEATURE } from '../src/index.ts'

const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/frames/turn.push.json', import.meta.url), 'utf8'))

describe('turn.push', () => {
  it('the fixture parses bridge to relay, and its outcome is one the relay knows', () => {
    const r = parseFrame(FIXTURE, { direction: 'bridge_to_relay' })
    expect(r.ok).toBe(true)
    if (r.ok && r.frame.type === 'turn.push') expect(asReplyOutcome(r.frame.outcome)).toBe('done')
    expect(TURN_PUSH_FEATURE).toBe('turn-push/1')
  })

  it('is never sent to an app or a bridge', () => {
    expect(parseFrame(FIXTURE, { direction: 'relay_to_app' }).ok).toBe(false)
    expect(parseFrame(FIXTURE, { direction: 'relay_to_bridge' }).ok).toBe(false)
  })

  it("an outcome of any shape, none, or a field a newer bridge adds still parses (the push is today's words, never lost)", () => {
    for (const outcome of ['later', 7, { a: 1 }, undefined])
      expect(parseFrame({ ...FIXTURE, outcome }, { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(parseFrame({ ...FIXTURE, card_id: 'c_x' }, { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(asReplyOutcome(7)).toBeUndefined()
  })

  it('needs a thread and a text', () => {
    const { thread_id: _t, ...noThread } = FIXTURE
    const { text: _x, ...noText } = FIXTURE
    expect(parseFrame(noThread, { direction: 'bridge_to_relay' }).ok).toBe(false)
    expect(parseFrame(noText, { direction: 'bridge_to_relay' }).ok).toBe(false)
  })
})

describe('reply push: false', () => {
  const reply = JSON.parse(readFileSync(new URL('../fixtures/frames/reply.json', import.meta.url), 'utf8'))

  it('parses, and keeps the mark for the relay to read', () => {
    const r = parseFrame({ ...reply, push: false }, { direction: 'bridge_to_relay' })
    expect(r.ok && (r.frame as { push?: unknown }).push).toBe(false)
  })

  it("an older relay's reply schema (no push field) still takes the reply and drops the mark, so it pushes as it always did", () => {
    const older = ReplyFrame.omit({ push: true })
    const r = older.safeParse({ ...reply, push: false })
    expect(r.success).toBe(true)
    expect(r.success && 'push' in r.data).toBe(false)
  })
})
