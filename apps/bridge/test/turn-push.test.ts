// One push per turn end on a dedicated thread (router/turn-push.ts), with its pieces faked: the kv, workers.json, the stop reason and the
// card check. The hub and relay path is in turn-push-bridge.test.ts.
import { describe, expect, test } from 'bun:test'
import { type ReplyOutcome, TURN_PUSH_FEATURE, type WorkersFileT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import type { StopReason } from '../src/router/stop-reason.ts'
import { type CardSources, cardWaiting, TurnPush, UNKNOWN_MS } from '../src/router/turn-push.ts'
import type { StoppedEvent } from '../src/router/worker-events-feed.ts'

const MIN = 60_000

function setup(
  o: {
    features?: string[]
    reason?: StopReason
    card?: boolean | ((since: number) => boolean)
    kvFails?: boolean
    every?: boolean
  } = {},
) {
  const clock = fakeClock('2031-03-10T12:00:00.000Z')
  const kv = new Map<string, string>()
  let entry: Record<string, unknown> | undefined = { state: 'busy', session_id: 's-1', cwd: '/home/alex/p' }
  let readable = true
  let staleSupervisor = false
  let beat: string | undefined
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
    everyReply: () => o.every === true,
    file: () =>
      readable
        ? ({
            v: 1,
            supervisor: {
              heartbeat_at:
                beat ?? (staleSupervisor ? '2031-03-10T11:00:00.000Z' : new Date(clock.now()).toISOString()),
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
    /** The supervisor's last heartbeat stays at this time (undefined: it writes a new one before every look again). */
    setBeat: (at: string | undefined) => {
      beat = at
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

test('a reply pushes itself when the owner wants every one, the relay takes no turn push or what is owed cannot be kept', () => {
  expect(setup().reply('Done.')).toBe(true) // marked: the turn's one push tells it
  for (const o of [{ every: true }, { features: [] }, { kvFails: true }]) expect(setup(o).reply('Done.')).toBe(false)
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

describe('the owner is always told, exactly once', () => {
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

describe('a wake from sleep, before the supervisor has written workers.json again', () => {
  /** A progress reply, a look while the turn runs, then nine hours with the lid closed. */
  const slept = () => {
    const x = setup()
    x.reply('Looking at the ferries now.')
    x.setBeat(x.clock.iso())
    x.tp.tick()
    x.clock.set(x.clock.now() + 9 * 60 * MIN)
    return x
  }

  test('no push while the turn still runs; the one push at its end says it needs the owner', () => {
    const x = slept()
    x.tp.tick() // the bridge looks first
    x.clock.set(x.clock.now() + 200)
    x.tp.tick() // and again at once (a file change brings a look of its own)
    expect(x.sent).toEqual([])
    x.clock.set(x.clock.now() + 2_000)
    x.setBeat(undefined) // the supervisor's first write after the wake: still busy
    x.tp.tick()
    x.clock.set(x.clock.now() + MIN)
    x.tp.tick()
    expect(x.sent).toEqual([])
    x.setReason({ kind: 'question', how: 'ask', uuid: 'u-1', at: x.clock.now() })
    x.tp.onEvent(ended(x.clock.iso()))
    expect(x.sent).toEqual([{ thread: 'trip', text: 'Looking at the ferries now.', outcome: 'needs_you' }])
  })
})
