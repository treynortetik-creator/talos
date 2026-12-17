// #1812 part 2b: reply records, the bridge's memory of which Slack bot events can be answered and where the answer goes.
import { describe, expect, test } from 'bun:test'
import { HistoryStore } from '../src/history-store.ts'
import { findReplyRecord, REPLY_MAX, REPLY_TTL_MS, replyKey, saveReplyRecord } from '../src/slack-reply-records.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const T0 = Date.parse('2031-03-05T10:00:00.000Z')
const eid = (n: number) => `e_${'0'.repeat(16)}${String(n).padStart(10, '0')}`
const REPLY_TO = { channel: 'D0123ABCD', ts: '1700000000.000100', team_id: 'T0TEAM001', bot_user_id: 'U0BOT0001' }
const ev = (n: number, over: Record<string, unknown> = {}) => ({
  id: eid(n),
  source: 'slack',
  connection: CONN,
  kind: 'slack.bot_dm',
  reply_to: REPLY_TO,
  ...over,
})
const store = () => new HistoryStore(':memory:')

describe('writing a record', () => {
  test('a bot event with a reply_to is kept under slack-reply/<event id> with its thread, kind and time', () => {
    const s = store()
    expect(saveReplyRecord(s, T0, ev(1) as never, 'general')).toBe(true)
    const raw = JSON.parse(s.kvGet(replyKey(eid(1))) as string)
    expect(raw).toEqual({
      connection: CONN,
      thread: 'general',
      kind: 'slack.bot_dm',
      reply_to: REPLY_TO,
      received_at: T0,
    })
  })

  test('an event with no reply_to (an old relay), another source or another kind is not kept', () => {
    const s = store()
    expect(saveReplyRecord(s, T0, ev(1, { reply_to: undefined }) as never, 'general')).toBe(false)
    expect(saveReplyRecord(s, T0, ev(2, { source: 'github' }) as never, 'general')).toBe(false)
    expect(saveReplyRecord(s, T0, ev(3, { kind: 'slack.dm' }) as never, 'general')).toBe(false)
    expect(s.kvKeys('slack-reply/')).toEqual([])
  })

  test('a bot DM whose channel is not a D id is not kept; a mention in a C channel is', () => {
    const s = store()
    expect(saveReplyRecord(s, T0, ev(1, { reply_to: { ...REPLY_TO, channel: 'C0123ABCD' } }) as never, 'general')).toBe(
      false,
    )
    expect(
      saveReplyRecord(
        s,
        T0,
        ev(2, { kind: 'slack.bot_mention', reply_to: { ...REPLY_TO, channel: 'C0123ABCD' } }) as never,
        'general',
      ),
    ).toBe(true)
  })

  test('the same event again (a redelivery) keeps the first time, so a record never lives longer for being replayed', () => {
    const s = store()
    saveReplyRecord(s, T0, ev(1) as never, 'general')
    saveReplyRecord(s, T0 + 5 * 24 * 3600_000, ev(1) as never, 'general')
    const r = findReplyRecord(s, T0 + 5 * 24 * 3600_000, eid(1))
    expect(r.ok && r.record.received_at).toBe(T0)
  })
})

describe('finding a record', () => {
  test('a record is found for seven days and then refused as expired (and removed)', () => {
    const s = store()
    saveReplyRecord(s, T0, ev(1) as never, 'general')
    expect(findReplyRecord(s, T0 + REPLY_TTL_MS - 1, eid(1)).ok).toBe(true)
    const late = findReplyRecord(s, T0 + REPLY_TTL_MS, eid(1))
    expect(late).toEqual({ ok: false, why: 'expired' })
    expect(s.kvGet(replyKey(eid(1)))).toBeUndefined()
  })

  test('an unknown event id, or text that is not an event id, is refused as missing', () => {
    const s = store()
    expect(findReplyRecord(s, T0, eid(9))).toEqual({ ok: false, why: 'missing' })
    expect(findReplyRecord(s, T0, '../x')).toEqual({ ok: false, why: 'missing' })
    expect(findReplyRecord(s, T0, '')).toEqual({ ok: false, why: 'missing' })
  })

  test('a stored record that does not read (damaged, or a bot DM with a non-D channel) is refused as missing', () => {
    const s = store()
    s.kvSet(replyKey(eid(1)), '{not json')
    s.kvSet(
      replyKey(eid(2)),
      JSON.stringify({
        connection: CONN,
        thread: 'general',
        kind: 'slack.bot_dm',
        reply_to: { ...REPLY_TO, channel: 'C0123ABCD' },
        received_at: T0,
      }),
    )
    expect(findReplyRecord(s, T0, eid(1))).toEqual({ ok: false, why: 'missing' })
    expect(findReplyRecord(s, T0, eid(2))).toEqual({ ok: false, why: 'missing' })
  })
})

describe('how many are kept', () => {
  test('at most 2,000: the oldest go first', () => {
    const s = store()
    for (let n = 1; n <= REPLY_MAX + 5; n++) saveReplyRecord(s, T0 + n, ev(n) as never, 'general')
    expect(s.kvKeys('slack-reply/').length).toBe(REPLY_MAX)
    expect(findReplyRecord(s, T0 + REPLY_MAX + 6, eid(1)).ok).toBe(false)
    expect(findReplyRecord(s, T0 + REPLY_MAX + 6, eid(5)).ok).toBe(false)
    expect(findReplyRecord(s, T0 + REPLY_MAX + 6, eid(6)).ok).toBe(true)
    expect(findReplyRecord(s, T0 + REPLY_MAX + 6, eid(REPLY_MAX + 5)).ok).toBe(true)
  })

  test('expired records are dropped when a new one is written', () => {
    const s = store()
    for (let n = 1; n <= 150; n++) saveReplyRecord(s, T0, ev(n) as never, 'general')
    saveReplyRecord(s, T0 + REPLY_TTL_MS + 1, ev(500) as never, 'general')
    expect(s.kvKeys('slack-reply/')).toEqual([replyKey(eid(500))])
  })
})
