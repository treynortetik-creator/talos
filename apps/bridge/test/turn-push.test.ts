// One push per turn end on a dedicated thread (router/turn-push.ts), with its pieces faked: the kv, workers.json, the stop reason and the
// card check. The hub and relay path is in turn-push-bridge.test.ts.
import { describe, expect, test } from 'bun:test'
import { type ReplyOutcome, TURN_PUSH_FEATURE, type WorkersFileT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import type { StopReason } from '../src/router/stop-reason.ts'
import {
  type CardSources,
  cardWaiting,
  GONE_GRACE_MS,
  OLD_WAY_TEXT,
  TurnPush,
  UNKNOWN_MS,
} from '../src/router/turn-push.ts'
import type { StoppedEvent } from '../src/router/worker-events-feed.ts'

const MIN = 60_000

function setup(
  o: {
    features?: string[]
    reason?: StopReason
    card?: boolean | ((since: number) => boolean)
    kvFails?: boolean
  } = {},
) {
  const clock = fakeClock('2031-03-10T12:00:00.000Z')
  const kv = new Map<string, string>()
  let entry: Record<string, unknown> | undefined = { state: 'busy', session_id: 's-1', cwd: '/home/alex/p' }
  let readable = true
  let staleSupervisor = false
  let reason: StopReason | undefined = 'reason' in o ? o.reason : { kind: 'none' }
  let card = o.card ?? false
  const cardSince: number[] = []
  const sent: Array<{ thread: string; text: string; outcome: ReplyOutcome | undefined }> = []
  const oldWay: Array<{ thread: string; text: string }> = []
  const tp = new TurnPush({
    now: () => clock.now(),
    kvGet: (k) => kv.get(k),
    kvSet: (k, v) => {
      if (o.kvFails && k.startsWith('turn_push:')) throw new Error('disk full')
      kv.set(k, v)
    },
    kvDelete: (k) => kv.delete(k),
    kvKeys: (p) => [...kv.keys()].filter((k) => k.startsWith(p)),
    dedicated: (t) => t === 'trip',
    file: () =>
      readable
        ? ({
            v: 1,
            supervisor: {
              heartbeat_at: staleSupervisor ? '2031-03-10T11:00:00.000Z' : new Date(clock.now()).toISOString(),
            },
            threads: entry ? { trip: entry } : {},
          } as unknown as WorkersFileT)
        : null,
    reason: () => reason,
    cardPending: (_t, since) => {
      cardSince.push(since)
      return typeof card === 'function' ? card(since) : card
    },
    send: (thread, text, outcome, settle) => {
      settle()
      sent.push({ thread, text, outcome })
      return true
    },
    sendOldWay: async (thread, text) => void oldWay.push({ thread, text }),
    warn: () => {},
  })
  tp.setRelayFeatures(o.features ?? [TURN_PUSH_FEATURE])
  /** What the hub does with one of the session's replies. */
  const take = (text: string, silent = false, session = 'trip') =>
    tp.take(session, { thread_id: session, text, format: 'markdown' }, silent)
  const reply = (text: string, silent = false, session = 'trip') => {
    const r = take(text, silent, session)
    r.accepted() // a reply whose send already settled
    return r.mark
  }
  return {
    clock,
    kv,
    tp,
    sent,
    oldWay,
    cardSince,
    take,
    reply,
    setEntry: (e: Record<string, unknown> | undefined) => {
      entry = e
    },
    setReadable: (r: boolean) => {
      readable = r
    },
    setStaleSupervisor: (s: boolean) => {
      staleSupervisor = s
    },
    setReason: (r: StopReason | undefined) => {
      reason = r
    },
    setCard: (c: boolean) => {
      card = c
    },
  }
}

const ended = (at = '2031-03-10T12:00:00.000Z'): StoppedEvent => ({
  kind: 'turn_ended',
  at,
  thread: 'trip',
  sessionId: 's-1',
  transcriptPath: null,
})
const exited = (): StoppedEvent => ({
  kind: 'exited',
  at: '2031-03-10T12:00:00.000Z',
  thread: 'trip',
  sessionId: 's-1',
  pid: 1,
  code: 1,
  signal: null,
  hostLost: false,
  asked: null,
  transcriptPath: null,
})
const U = 'u-1'

describe('one push per turn end', () => {
  test('two replies, then turn_ended: both silent, ONE push with the outcome and the last reply in plain text', () => {
    const x = setup()
    expect(x.reply('First **part**.')).toBe(true)
    expect(x.reply('The report is **ready**.')).toBe(true)
    expect(x.sent).toEqual([])
    x.tp.onEvent(ended())
    x.tp.onEvent(ended())
    x.tp.tick()
    expect(x.sent).toEqual([{ thread: 'trip', text: 'The report is ready.', outcome: 'done' }])
  })

  test('each stop kind maps to its outcome', () => {
    const cases: Array<[StopReason | undefined, ReplyOutcome | undefined]> = [
      [{ kind: 'none' }, 'done'],
      [{ kind: 'question', how: 'text', uuid: U, at: undefined }, 'needs_you'],
      [{ kind: 'question', how: 'ask', uuid: U, at: undefined }, 'needs_you'],
      [{ kind: 'stuck', how: 'repeat', uuid: U, at: undefined }, 'failed'],
      [{ kind: 'error', uuid: U, at: undefined, error: { kind: 'overloaded' } as never }, 'failed'],
      [{ kind: 'refused', uuid: U, at: undefined, error: { kind: 'refusal' } as never }, 'failed'],
      [undefined, undefined], // no transcript to read: today's words
    ]
    for (const [reason, outcome] of cases) {
      const x = setup({ reason })
      x.reply('Hello.')
      x.tp.onEvent(ended())
      expect(
        x.sent.map((s) => s.outcome),
        JSON.stringify(reason),
      ).toStrictEqual([outcome])
    }
  })

  test('a pending card at turn end gives NO turn push (its card.create was the push), and beats a question', () => {
    const x = setup({ reason: { kind: 'question', how: 'text', uuid: U, at: undefined }, card: true })
    x.reply('Can I send it?')
    x.tp.onEvent(ended())
    x.tp.tick()
    expect(x.sent).toEqual([])
    expect(x.tp.owes('trip')).toBe(false) // settled: a later exit pushes nothing either
    x.tp.onEvent(exited())
    expect(x.sent).toEqual([])
  })

  test('the relay not listing turn-push/1: nothing is silenced and nothing is owed', () => {
    const x = setup({ features: ['thread-sessions/1'] })
    expect(x.reply('Hello.')).toBe(false)
    x.tp.onEvent(ended())
    expect(x.sent).toEqual([])
  })

  test("a reply the agent sent silent stays silent and owes nothing; a main or shared thread's is never silenced", () => {
    const x = setup()
    expect(x.reply('quiet note', true)).toBe(false)
    expect(x.reply('main note', false, 'general')).toBe(false)
    x.tp.onEvent(ended())
    expect(x.sent).toEqual([])
  })
})

describe('the owner is always told, exactly once', () => {
  test('a late failed reply does not make a paid turn owe another push', () => {
    const x = setup()
    x.reply('First reply.')
    const pending = x.take('Second reply.')
    x.tp.onEvent(ended())
    pending.undo()
    expect(x.tp.owes('trip')).toBe(false)
    x.tp.onEvent(ended())
    expect(x.sent).toHaveLength(1)
  })

  test('a late failed reply leaves a newer identical reply owed', () => {
    const x = setup()
    const pending = x.take('Still working.')
    expect(x.reply('Still working.')).toBe(true)
    pending.undo()
    x.tp.onEvent(ended())
    expect(x.sent).toEqual([{ thread: 'trip', text: 'Still working.', outcome: 'done' }])
  })

  test('a failed reply still restores the earlier reply while its own push is owed', () => {
    const x = setup()
    x.reply('First reply.')
    x.take('Failed reply.').undo()
    x.tp.onEvent(ended())
    expect(x.sent).toEqual([{ thread: 'trip', text: 'First reply.', outcome: 'done' }])
  })

  test('a crash (exited, no turn_ended) pushes once with no outcome; nothing after', () => {
    const x = setup()
    x.reply('Working on it.')
    x.tp.onEvent(exited())
    x.tp.onEvent(ended())
    x.setEntry(undefined)
    x.clock.set(x.clock.now() + 2 * UNKNOWN_MS)
    x.tp.tick()
    expect(x.sent).toStrictEqual([{ thread: 'trip', text: 'Working on it.', outcome: undefined }])
  })

  test('the session gone from workers.json with no event: one push after the grace, not before', () => {
    const x = setup()
    x.reply('Working on it.')
    x.setEntry(undefined)
    x.tp.tick()
    x.clock.set(x.clock.now() + GONE_GRACE_MS - 1)
    x.tp.tick()
    expect(x.sent).toEqual([])
    x.clock.set(x.clock.now() + 1)
    x.tp.tick()
    x.tp.tick()
    expect(x.sent.map((s) => s.outcome)).toStrictEqual([undefined])
  })

  test('a session that is no longer live (parked) counts as gone', () => {
    const x = setup()
    x.reply('Working on it.')
    x.setEntry({ state: 'parked', session_id: 's-1' })
    x.tp.tick()
    x.clock.set(x.clock.now() + GONE_GRACE_MS)
    x.tp.tick()
    expect(x.sent).toHaveLength(1)
  })

  test('workers.json unreadable and nothing heard: one push after 10 minutes, not before', () => {
    const x = setup()
    x.reply('Working on it.')
    x.setReadable(false)
    x.clock.set(x.clock.now() + UNKNOWN_MS - 1)
    x.tp.tick()
    expect(x.sent).toEqual([])
    x.clock.set(x.clock.now() + 1)
    x.tp.tick()
    x.tp.tick()
    expect(x.sent.map((s) => s.outcome)).toStrictEqual([undefined])
  })

  test('a long turn with gaps over 10 minutes while the session runs: ONE push, at its end', () => {
    const x = setup()
    for (let i = 0; i < 4; i++) {
      x.reply(`step ${i}`)
      x.clock.set(x.clock.now() + 25 * MIN) // set, never advance, for a long jump
      x.tp.tick()
    }
    expect(x.sent).toEqual([])
    x.tp.onEvent(ended(new Date(x.clock.now()).toISOString()))
    expect(x.sent).toEqual([{ thread: 'trip', text: 'step 3', outcome: 'done' }])
  })

  test("a turn_ended from before the turn's last reply (an earlier turn's, read late) pays nothing; this turn's end does", () => {
    const x = setup()
    x.clock.set(x.clock.now() + 5 * MIN)
    x.reply('New turn, first reply.')
    x.tp.onEvent(ended()) // at the clock's start: before the reply
    expect(x.sent).toEqual([])
    x.setEntry({ state: 'live', session_id: 's-1', last_turn_at: new Date(x.clock.now() + 1000).toISOString() })
    x.tp.tick() // the backstop: workers.json says this turn ended
    expect(x.sent.map((s) => s.outcome)).toEqual(['done'])
  })

  test('a dropped turn_ended: workers.json last_turn_at past the last reply ends the turn, once', () => {
    const x = setup()
    x.reply('Done it.')
    x.clock.set(x.clock.now() + 5_000)
    x.setEntry({ state: 'live', session_id: 's-1', last_turn_at: new Date(x.clock.now()).toISOString() })
    x.tp.tick()
    x.tp.tick()
    expect(x.sent.map((s) => s.outcome)).toEqual(['done'])
    x.tp.onEvent(ended()) // the event, late: nothing more
    expect(x.sent).toHaveLength(1)
  })

  test('an older last_turn_at (the turn before) does not end this one', () => {
    const x = setup()
    x.setEntry({ state: 'live', session_id: 's-1', last_turn_at: new Date(x.clock.now() - 1000).toISOString() })
    x.reply('Still going.')
    x.tp.tick()
    expect(x.sent).toEqual([])
  })

  test('what is owed survives a bridge restart (kv), and is paid once by the new one', () => {
    const x = setup()
    x.reply('Half way.')
    const again = setup()
    for (const [k, v] of x.kv) again.kv.set(k, v)
    again.tp.onEvent(ended())
    again.tp.onEvent(ended())
    expect(again.sent).toEqual([{ thread: 'trip', text: 'Half way.', outcome: 'done' }])
  })
})

describe('review round 1', () => {
  test('what is owed cannot be written: no mark (the reply pushes itself), nothing owed, no throw', () => {
    const x = setup({ kvFails: true })
    expect(x.reply('Hello.')).toBe(false)
    expect(x.tp.owes('trip')).toBe(false)
  })

  test("the card check looks from the turn's FIRST marked reply, not its last", () => {
    const x = setup()
    const first = x.clock.now()
    x.reply('One.')
    x.clock.set(first + 5 * MIN)
    x.reply('Two.')
    x.tp.onEvent(ended(new Date(x.clock.now()).toISOString()))
    expect(x.cardSince).toEqual([first])
  })

  test.each([
    { name: 'a card from this turn covers the push', cardOffset: -1000, lastEndOffset: -4000, sends: 0 },
    { name: 'a card before this turn does not cover the push', cardOffset: -3000, lastEndOffset: -4000, sends: 1 },
    {
      name: 'a stale start does not count a card from the older turn',
      cardOffset: -1000,
      lastEndOffset: -500,
      sends: 1,
    },
  ])('$name', ({ cardOffset, lastEndOffset, sends }) => {
    let cardAt = 0
    const x = setup({ card: (since) => cardAt >= since })
    const firstReply = x.clock.now()
    cardAt = firstReply + cardOffset
    x.setEntry({
      state: 'busy',
      session_id: 's-1',
      turn_started_at: new Date(firstReply - 2000).toISOString(),
      last_turn_at: new Date(firstReply + lastEndOffset).toISOString(),
    })
    x.reply('A reply after the card.')
    x.tp.onEvent(ended())
    x.tp.onEvent(ended())
    expect(x.sent).toHaveLength(sends)
    expect(x.tp.owes('trip')).toBe(false)
  })

  test("cardWaiting: a ledger card from before the turn is an earlier turn's; one made in it, or a permission/question card, waits", () => {
    const now = Date.parse('2031-03-10T12:00:00.000Z')
    const iso = (ms: number) => new Date(ms).toISOString()
    const src = (created: number, perm = false): CardSources => ({
      ledger: { list: () => [{ thread_id: 'trip', created_at: iso(created), expires_at: iso(now + MIN) }] },
      permission: { pendingFor: () => perm },
    })
    expect(cardWaiting(src(now - MIN), 'trip', now - 1000, now)).toBe(false)
    expect(cardWaiting(src(now - 1000), 'trip', now - 1000, now)).toBe(true)
    expect(cardWaiting(src(now - MIN), 'other', now - 2 * MIN, now)).toBe(false)
    expect(cardWaiting(src(now - MIN, true), 'trip', now, now)).toBe(true)
  })

  test('the relay drops turn-push/1 while turns owe: each paid at once the old way, once; later replies push themselves', () => {
    const x = setup()
    x.reply('Working on it.')
    x.tp.setRelayFeatures(['thread-sessions/1'])
    x.tp.setRelayFeatures(['thread-sessions/1'])
    expect(x.oldWay).toEqual([{ thread: 'trip', text: OLD_WAY_TEXT }])
    expect(x.tp.owes('trip')).toBe(false)
    expect(x.reply('After.')).toBe(false)
    x.tp.onEvent(ended())
    expect(x.sent).toEqual([])
  })

  test('a stop line about a stop the paid turn push already told is quiet; a later stop is not', () => {
    const x = setup({ reason: { kind: 'question', how: 'text', uuid: U, at: undefined } })
    x.reply('Shall I book it?')
    const asked = x.clock.now()
    x.tp.onEvent(ended())
    expect(x.sent.map((s) => s.outcome)).toEqual(['needs_you'])
    x.clock.set(asked + 30_000) // the stop line's poll, later: the turn is no longer owed
    expect(x.tp.quietsLine('trip', { busy: false, reasonAt: asked })).toBe(true)
    expect(x.tp.quietsLine('trip', { busy: false, reasonAt: asked + 20_000 })).toBe(false)
    expect(x.tp.quietsLine('trip', { busy: false })).toBe(false)
  })
})

test('two rejected sends cannot resurrect a failed reply', () => {
  const x = setup()
  const first = x.take('First rejected reply.')
  const second = x.take('Second rejected reply.')
  first.undo()
  second.undo()
  x.tp.onEvent(ended())
  expect(x.sent).toEqual([])
})

test('a valid long Markdown reply produces a valid turn.push', async () => {
  const { markdownToPlain, parseFrame } = await import('@talos-app/protocol')
  const { turnPushFrame } = await import('../src/frames-out.ts')
  const x = setup()
  const table = 'a|b|c|d|e|f|g|h|i|j\n-|-|-|-|-|-|-|-|-|-\na|b|c|d|e|f|g|h|i|j\n'
  // Position the emoji across the UTF-16 cutoff after the renderer expands the table.
  const prefix = table + 'x'.repeat(32_000 - markdownToPlain(`${table}x`).length)
  const text = `${prefix}😀`.padEnd(32_000, 'x')
  const { id, ts, v, thread_id } = turnPushFrame(x.clock.now(), 'trip', '', 'done')
  const message = {
    id: `m_${id}`,
    thread_id,
    author: 'agent',
    kind: 'text',
    text,
    format: 'markdown',
    attachments: [],
    via: 'headless',
    created_at: ts,
  }
  const direction = { direction: 'bridge_to_relay' } as const
  expect(parseFrame({ v, id, ts, type: 'reply', message }, direction).ok).toBe(true)
  x.reply(text)
  x.tp.onEvent(ended())
  const push = x.sent[0]!
  const frame = turnPushFrame(x.clock.now(), push.thread, push.text, push.outcome)
  expect(parseFrame(frame, direction).ok).toBe(true)
  expect(frame.text).toBe(markdownToPlain(prefix))
})

describe('turns completed between polls', () => {
  test('two turns completed between polls each notify the owner', () => {
    const x = setup()
    const start = x.clock.now()
    x.reply('First result.')
    const firstEnd = ended(new Date(start + 100).toISOString())
    x.clock.set(start + 200)
    x.reply('Second result.')
    x.clock.set(start + 300)
    x.tp.onEvent(firstEnd)
    x.tp.onEvent(ended(new Date(x.clock.now()).toISOString()))
    expect(x.sent.map((p) => p.text)).toEqual(['First result.', 'Second result.'])
  })
})

describe('clock and timing edge cases', () => {
  test('a delayed turn push does not silence a later turn’s question', () => {
    const x = setup()
    x.reply('First result.')
    const firstEnd = ended(x.clock.iso())
    x.clock.advance(500)
    const questionAt = x.clock.now()
    x.clock.advance(500)
    x.tp.onEvent(firstEnd)
    expect(x.sent.map((p) => p.text)).toEqual(['First result.'])
    expect(x.tp.quietsLine('trip', { busy: false, reasonAt: questionAt })).toBe(false)
  })

  test('on the polling path the paid mark is the observed turn end, not the poll time', () => {
    const x = setup()
    x.reply('First result.')
    const endedAt = x.clock.now() + 100
    x.setEntry({ state: 'busy', session_id: 's-1', last_turn_at: new Date(endedAt).toISOString() })
    x.clock.advance(1000)
    x.tp.tick()
    expect(x.sent.map((p) => p.text)).toEqual(['First result.'])
    expect(x.tp.quietsLine('trip', { busy: false, reasonAt: endedAt })).toBe(true)
    expect(x.tp.quietsLine('trip', { busy: false, reasonAt: endedAt + 500 })).toBe(false)
  })
  test('a turn_ended still pays when an older owed reply is stamped after it (a backward clock step)', () => {
    const x = setup()
    x.clock.advance(5_000)
    x.reply('Stamped before the step.') // at start + 5 s
    x.clock.set(x.clock.now() - 5_000) // the clock steps back to the start
    x.reply('Stamped after the step.') // at the start
    const end = new Date(x.clock.now() + 500).toISOString() // the end falls between the two stamps
    x.tp.onEvent(ended(end))
    expect(x.sent.map((p) => p.text)).toEqual(['Stamped after the step.'])
    // the next tick sees workers.json busy with this very end: nothing is left owed
    x.clock.advance(1000)
    x.setEntry({ state: 'busy', session_id: 's-1', last_turn_at: end })
    x.tp.tick()
    x.tp.tick()
    expect(x.sent.map((p) => p.text)).toEqual(['Stamped after the step.'])
  })
  for (const state of ['busy', 'idle']) {
    test(`a turn_ended after a clock step pays the turn's last reply once, not an older-stamped one then again (${state})`, () => {
      const x = setup()
      x.clock.advance(5_000)
      x.reply('Stamped before the step.') // A, at start + 5 s
      x.clock.set(x.clock.now() - 5_000)
      x.reply('Stamped after the step.') // B, at the start: the turn's last reply
      const end = new Date(x.clock.now() + 500).toISOString()
      x.tp.onEvent(ended(end))
      expect(x.sent.map((p) => p.text)).toEqual(['Stamped after the step.'])
      x.clock.advance(1000)
      x.setEntry({ state, session_id: 's-1', last_turn_at: end })
      x.tp.tick()
      x.clock.advance(UNKNOWN_MS)
      x.tp.tick()
      x.tp.tick()
      expect(x.sent).toHaveLength(1)
    })
  }
  test('a stale supervisor does not take a last_turn_at the reply already sat after as its end; the 10 minutes backstop pays', () => {
    const x = setup()
    x.setStaleSupervisor(true)
    const previousEnd = x.clock.iso()
    x.clock.set(x.clock.now() - MIN) // the clock steps back: the reply is stamped before the earlier turn end
    x.setEntry({ state: 'busy', session_id: 's-1', last_turn_at: previousEnd })
    expect(x.reply('Part one.')).toBe(true)
    x.tp.tick()
    expect(x.sent).toEqual([])
    x.clock.set(x.clock.now() + UNKNOWN_MS - 1)
    x.tp.tick()
    expect(x.sent).toEqual([])
    x.clock.set(x.clock.now() + 1)
    x.tp.tick()
    x.tp.tick()
    expect(x.sent.map((p) => p.text)).toEqual(['Part one.'])
  })
  test('a stop line decided at a turn_ended while the turn owes its push is silent, even if its record is stamped after the end', () => {
    const x = setup()
    x.reply('Result.')
    const endedAt = x.clock.now() + 100
    // The stop watch runs first at an event (quiet-wiring.ts), while the push is still owed: the record time is not consulted.
    expect(x.tp.quietsLine('trip', { event: 'turn_ended', busy: false, reasonAt: endedAt + 5_000 })).toBe(true)
    x.tp.onEvent(ended(new Date(endedAt).toISOString()))
    expect(x.sent).toHaveLength(1)
  })
  test('a backward clock correction does not announce a still-busy turn as done', () => {
    const x = setup()
    const previousEnd = x.clock.iso()
    x.clock.set(x.clock.now() - MIN)
    x.setEntry({ state: 'busy', session_id: 's-1', turn_started_at: x.clock.iso(), last_turn_at: previousEnd })
    expect(x.reply('Part one.')).toBe(true)
    x.tp.tick()
    expect(x.sent).toEqual([])
  })
  test('after a backward clock correction, a real new completion still pays the push', () => {
    const x = setup()
    const previousEnd = x.clock.iso()
    x.clock.set(x.clock.now() - MIN)
    x.setEntry({ state: 'busy', session_id: 's-1', turn_started_at: x.clock.iso(), last_turn_at: previousEnd })
    x.reply('Part one.')
    x.tp.tick()
    x.clock.advance(1000)
    x.setEntry({ state: 'live', session_id: 's-1', last_turn_at: x.clock.iso() })
    x.tp.tick()
    expect(x.sent.map((p) => p.text)).toEqual(['Part one.'])
  })
})
