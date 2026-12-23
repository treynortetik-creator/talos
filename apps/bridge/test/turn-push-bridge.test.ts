// One push per turn end, through the real bridge (main's hub, its router and the worker events feed) and the fake relay: a dedicated
// thread's agent replies go out with `push: false` (not silent: they count unread) while the relay lists turn-push/1, and the turn's end sends ONE turn.push with its outcome. With
// the feature unlisted, and on main or a shared thread, every reply pushes as it always did. No real claude: workers.json and the
// transcript are written as the supervisor and Claude Code write them.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BRIDGE_STANDBY_FEATURE, type MessageT, newId, newUlid, TURN_PUSH_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { claudeConfigDir } from '../src/claude-dir.ts'
import { STOP_LINE } from '../src/router/stop-reason-words.ts'
import { QUESTION_QUIET_MS } from '../src/router/stop-watch.ts'
import { transcriptPath } from '../src/router/worker-context.ts'
import { deliverAgentMessage, snapshotUnanswered } from '../src/tools/send.ts'
import { eventually, type Harness, sleep, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const DEFAULT_RELAY = ['schedules/1', 'schedules/2', 'thread-sessions/1', BRIDGE_STANDBY_FEATURE]
const fresh = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const r = JSON.parse(l) as Record<string, unknown>
      if ('timestamp' in r) r.timestamp = new Date().toISOString()
      return JSON.stringify(r)
    })

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

/** `transcript`: written before the first look (the Claude folder is shared by this file's tests: never a leftover from the one before). */
async function start(transcript = 'normal-end', feature = true, home = tempHome()) {
  h = await startHarness({
    home,
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TALOS_INBOX_ROOT: join(home, '.talos-inbox') },
    relay: { relayFeatures: feature ? [...DEFAULT_RELAY, TURN_PUSH_FEATURE] : DEFAULT_RELAY },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, thread('trip', 'Trip', { session: 'dedicated' }), thread('shared_one', 'Shared')],
      dedicated: { enabled: true },
    })) as never,
  })
  const x = h
  await waitFor(() => existsSync(join(x.home, 'run', 'hub.sock')))
  const claude = claudeConfigDir(x.bridge.ctx.env.userHome, x.bridge.ctx.env.claudeConfigDir)
  putTranscript(claude, transcript)
  writeWorkers(x)
  x.bridge.optionCTick() // the first look: the events cursor at the log's end
  return { x, claude }
}

function writeWorkers(x: Harness, over: Record<string, unknown> = {}) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          state: 'busy',
          session_id: SESSION,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/project',
          restarts: [],
          error: null,
          ...over,
        },
      },
    }),
  )
}

function putTranscript(claude: string, name: string) {
  const path = transcriptPath(claude, '/home/alex/project', SESSION)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${fresh(name).join('\n')}\n`)
  const at = new Date(Date.now() - 60_000)
  utimesSync(path, at, at)
}

let seq = 0
function event(x: Harness, e: Record<string, unknown>) {
  seq++
  appendFileSync(join(x.home, 'worker-events.jsonl'), `${JSON.stringify({ v: 1, generation: 1, seq, ...e })}\n`)
}
/** A turn's end as the supervisor tells it: workers.json goes live with last_turn_at, and the event line, both at the same moment. */
const turnEnded = (x: Harness) => {
  const at = new Date().toISOString()
  writeWorkers(x, { state: 'live', last_turn_at: at })
  event(x, { kind: 'turn_ended', at, thread: 'trip', sessionId: SESSION, transcriptPath: null })
  return at
}
const crashed = (x: Harness) =>
  event(x, {
    kind: 'exited',
    at: new Date().toISOString(),
    thread: 'trip',
    sessionId: SESSION,
    pid: 4242,
    code: 1,
    signal: null,
    hostLost: false,
    asked: null,
    transcriptPath: null,
  })

/** What the session's `reply` tool sends, through main's hub. */
const sessionReply = (x: Harness, text: string, flags?: { push?: boolean; silent?: boolean }) =>
  x.bridge.hub?.onOut('trip', {
    v: 1,
    type: 'reply',
    id: newUlid(),
    ts: new Date().toISOString(),
    ...flags,
    message: {
      id: `m_${newUlid()}`,
      thread_id: 'trip',
      author: 'agent',
      kind: 'text',
      text,
      format: 'markdown',
      attachments: [],
      via: 'headless',
      created_at: new Date().toISOString(),
    },
  })

/** Every push the relay was asked for: each reply frame not marked silent or `push: false`, and each turn.push (one per frame id). */
function pushes(x: Harness): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const f of x.relay.frames) {
    if (f.direction !== 'from_bridge') continue
    const raw = f.raw as Record<string, unknown>
    if (seen.has(String(raw.id))) continue
    seen.add(String(raw.id))
    const m = raw.message as MessageT | undefined
    if (raw.type === 'reply' && !raw.silent && raw.push !== false) out.push(`reply ${m?.thread_id}: ${m?.text}`)
    if (raw.type === 'turn.push') out.push(`turn ${raw.thread_id} ${raw.outcome ?? '-'}: ${raw.text}`)
  }
  return out
}
const replies = (x: Harness, thread: string) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && (f.raw as { type?: string }).type === 'reply')
    .map((f) => f.raw as { silent?: boolean; push?: unknown; message: MessageT })
    .filter((r) => r.message.thread_id === thread)
const stopLine = (x: Harness) => replies(x, 'trip').find((r) => r.message.author === 'system')
/** The bridge's polls after a question's quiet wait, the session still sitting at the turn end `at`. */
async function afterTheQuestionWait(x: Harness, at: string) {
  const end = Date.parse(at)
  try {
    for (const ms of [QUESTION_QUIET_MS + 1_000, QUESTION_QUIET_MS + 11_000, 10 * 60_000]) {
      setSystemTime(new Date(end + ms))
      writeWorkers(x, { state: 'live', last_turn_at: at }) // a fresh heartbeat
      x.bridge.optionCTick()
      await quiet()
    }
  } finally {
    setSystemTime()
  }
}
const quiet = () => sleep(t(200)) // timing-ok: negative window: nothing more is sent

describe('one push per turn end, through the hub', () => {
  test('the bridge hello lists turn-push/1, so a relay that takes it says so', async () => {
    const { x } = await start()
    const hello = x.relay.frames.find(
      (f) => f.direction === 'from_bridge' && (f.raw as { type?: string }).type === 'hello',
    )
    const raw = (hello?.raw ?? {}) as { client?: { features?: string[] } }
    expect(raw.client?.features).toContain(TURN_PUSH_FEATURE)
  })

  test('two replies then turn_ended: both push:false (not silent), then ONE turn.push with the outcome and the last reply', async () => {
    const { x } = await start()
    expect(await sessionReply(x, 'First part.')).toMatchObject({ ok: true })
    expect(await sessionReply(x, 'The report is **ready**.')).toMatchObject({ ok: true })
    // not silent: the relay counts them unread and the apps show their banners, as any reply
    expect(replies(x, 'trip').map((r) => [r.silent, r.push])).toStrictEqual([
      [undefined, false],
      [undefined, false],
    ])
    turnEnded(x)
    x.bridge.optionCTick()
    await eventually(() => expect(pushes(x)).toEqual(['turn trip done: The report is ready.']))
    x.bridge.optionCTick()
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toEqual(['turn trip done: The report is ready.'])
  })

  test('a turn that ends on a question: the turn push says Needs you at once, and the stop line 2 minutes later is silent (one push in all)', async () => {
    const { x, claude } = await start()
    await sessionReply(x, 'Shall I book it?')
    putTranscript(claude, 'trailing-question') // the turn's end, as Claude Code writes it
    const at = turnEnded(x)
    x.bridge.optionCTick()
    await eventually(() => expect(pushes(x)).toEqual(['turn trip needs_you: Shall I book it?']))
    expect(stopLine(x)).toBeUndefined() // not yet: a question waits for 2 still minutes
    await afterTheQuestionWait(x, at)
    expect(stopLine(x)?.message.text).toBe(STOP_LINE.text('Trip'))
    expect(stopLine(x)?.silent).toBe(true)
    expect(pushes(x)).toEqual(['turn trip needs_you: Shall I book it?'])
  })

  test('a question the agent only wrote in its terminal: nothing at the turn end, one push from the stop line 2 minutes later', async () => {
    const { x, claude } = await start()
    putTranscript(claude, 'trailing-question')
    const at = turnEnded(x)
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toEqual([])
    await afterTheQuestionWait(x, at)
    expect(stopLine(x)?.silent).toBeUndefined()
    expect(pushes(x)).toEqual([`reply trip: ${STOP_LINE.text('Trip')}`])
  })

  test('a pending card at turn end: no turn push', async () => {
    const { x } = await start()
    await sessionReply(x, 'I made a card for it.')
    const perm = x.bridge.ctx.permission
    const was = perm.pendingFor.bind(perm)
    perm.pendingFor = (thread: string) => thread === 'trip' || was(thread)
    try {
      turnEnded(x)
      x.bridge.optionCTick()
      await quiet()
      expect(pushes(x)).toEqual([])
      expect(x.bridge.ctx.turnPush?.owes('trip')).toBe(false)
    } finally {
      perm.pendingFor = was
    }
  })

  test('a slow ack (the reply acked after the turn ended): still ONE turn.push, as what is owed was written before the send', async () => {
    const { x } = await start()
    const tr = x.bridge.ctx.transport
    const real = tr.sendDurable.bind(tr)
    let release = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    tr.sendDurable = (async (f: Parameters<typeof real>[0]) => {
      await gate
      return real(f)
    }) as typeof tr.sendDurable
    try {
      const sent = sessionReply(x, 'Slow one.')
      await sleep(t(20)) // timing-ok: the turn's end comes after the reply reached the hub
      turnEnded(x)
      x.bridge.optionCTick()
      release()
      expect(await sent).toMatchObject({ ok: true })
      await eventually(() => expect(pushes(x)).toEqual(['turn trip done: Slow one.']))
    } finally {
      tr.sendDurable = real
    }
  })

  test('what is owed cannot be written: the reply goes with its own push and never fails over it', async () => {
    const { x } = await start()
    const store = x.bridge.ctx.store
    const real = store.kvSet.bind(store)
    store.kvSet = (k: string, v: string) => {
      if (k.startsWith('turn_push:')) throw new Error('disk full')
      return real(k, v)
    }
    try {
      expect(await sessionReply(x, 'Pushed itself.')).toMatchObject({ ok: true })
      expect(await sessionReply(x, 'Worker marked its reply.', { push: false })).toMatchObject({ ok: true })
      expect(await sessionReply(x, 'Silent reply.', { push: false, silent: true })).toMatchObject({ ok: true })
    } finally {
      store.kvSet = real
    }
    turnEnded(x)
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toEqual(['reply trip: Pushed itself.', 'reply trip: Worker marked its reply.'])
  })

  test('the relay stops listing turn-push/1 while a turn owes its push: paid at once, the old way (a plain notice), never dropped', async () => {
    const { x } = await start()
    await sessionReply(x, 'Working on it.')
    x.bridge.ctx.turnPush?.setRelayFeatures(DEFAULT_RELAY)
    await eventually(() => expect(pushes(x)).toEqual(['reply trip: New replies in this thread.']))
    turnEnded(x)
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toHaveLength(1)
  })

  test('a crash with no turn_ended: ONE turn.push with no outcome, nothing after', async () => {
    const { x } = await start()
    await sessionReply(x, 'Working on it.')
    crashed(x)
    x.bridge.optionCTick()
    await eventually(() => expect(pushes(x)).toEqual(['turn trip -: Working on it.']))
    writeWorkers(x, { state: 'failed' })
    turnEnded(x)
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toHaveLength(1)
  })

  test('the relay not listing turn-push/1: every reply pushes as it always did, and no turn.push is sent', async () => {
    const { x } = await start('normal-end', false)
    await sessionReply(x, 'First part.')
    await sessionReply(x, 'Second part.')
    turnEnded(x)
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toEqual(['reply trip: First part.', 'reply trip: Second part.'])
  })

  test("main and a shared thread are unchanged: main's own replies push each, and owe no turn push", async () => {
    const { x } = await start()
    const msg = (thread_id: string, text: string): MessageT => ({
      id: newId('m'),
      thread_id,
      author: 'agent',
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
    })
    await deliverAgentMessage(x.bridge.ctx, msg('general', 'Main one.'), {
      settles: snapshotUnanswered(x.bridge.ctx, 'general'),
    })
    await deliverAgentMessage(x.bridge.ctx, msg('shared_one', 'Shared one.'), {
      settles: snapshotUnanswered(x.bridge.ctx, 'shared_one'),
    })
    x.bridge.optionCTick()
    await quiet()
    expect(pushes(x)).toEqual(['reply general: Main one.', 'reply shared_one: Shared one.'])
    expect(x.bridge.ctx.store.kvKeys('turn_push:')).toEqual([])
  })
})

test('a turn push survives a temporary outbox insert failure', async () => {
  const { x } = await start()
  expect(await sessionReply(x, 'Result ready.')).toMatchObject({ ok: true })
  const store = x.bridge.ctx.store
  const insert = store.outboxAdd.bind(store)
  let failures = 0
  store.outboxAdd = (...args) => {
    if (args[1] === 'turn.push') {
      failures++
      throw new Error('temporary outbox failure')
    }
    return insert(...args)
  }
  try {
    turnEnded(x)
    x.bridge.optionCTick()
    expect(failures).toBe(1)
    writeWorkers(x) // a new turn starts while the previous notification is waiting
    expect(await sessionReply(x, 'Next turn.')).toMatchObject({ ok: true })
  } finally {
    store.outboxAdd = insert
  }
  await x.stop()
  h = undefined
  const { x: restarted } = await start('normal-end', true, x.home)
  // The restarted harness has a new fake app key, which can also trigger an inbox notice.
  const tripPushes = () => pushes(restarted).filter((push) => /^(turn|reply) trip[ :]/.test(push))
  await eventually(() => expect(tripPushes()).toEqual(['turn trip done: Result ready.']))
  turnEnded(restarted)
  restarted.bridge.optionCTick()
  await eventually(() => expect(tripPushes()).toEqual(['turn trip done: Result ready.', 'turn trip done: Next turn.']))
})

test('a turn push is retried on the next poll once the outbox recovers, and goes out once (#487)', async () => {
  const { x } = await start()
  expect(await sessionReply(x, 'Result ready.')).toMatchObject({ ok: true })
  const store = x.bridge.ctx.store
  const insert = store.outboxAdd.bind(store)
  let failures = 0
  store.outboxAdd = (...args) => {
    if (args[1] === 'turn.push') {
      failures++
      throw new Error('temporary outbox failure')
    }
    return insert(...args)
  }
  try {
    turnEnded(x)
    x.bridge.optionCTick()
    expect(failures).toBe(1)
    expect(store.kvKeys('turn_push_retry:')).toHaveLength(1) // kept under its frame id until the insert lands
    expect(pushes(x)).toEqual([])
  } finally {
    store.outboxAdd = insert
  }
  x.bridge.optionCTick()
  await eventually(() => expect(pushes(x)).toEqual(['turn trip done: Result ready.']))
  expect(failures).toBe(1)
  expect(store.kvKeys('turn_push_retry:')).toEqual([])
  x.bridge.optionCTick()
  x.bridge.optionCTick()
  await quiet()
  expect(pushes(x)).toEqual(['turn trip done: Result ready.'])
  expect(
    x.relay.frames.filter((f) => (f.raw as { type?: string }).type === 'turn.push' && f.direction === 'from_bridge'),
  ).toHaveLength(1)
})

test('a reply pushes itself while both writes for the previous completion fail', async () => {
  const { x } = await start()
  expect(await sessionReply(x, 'First turn.')).toMatchObject({ ok: true })
  const store = x.bridge.ctx.store
  const insert = store.outboxAdd.bind(store)
  const save = store.kvSet.bind(store)
  store.outboxAdd = (...args) => {
    if (args[1] === 'turn.push') throw new Error('temporary outbox failure')
    return insert(...args)
  }
  store.kvSet = (key, value) => {
    if (key.startsWith('turn_push_retry:')) throw new Error('temporary retry write failure')
    return save(key, value)
  }
  try {
    turnEnded(x)
    x.bridge.optionCTick()
    writeWorkers(x)
    expect(await sessionReply(x, 'Next turn.')).toMatchObject({ ok: true })
  } finally {
    store.outboxAdd = insert
    store.kvSet = save
  }
  x.bridge.optionCTick()
  turnEnded(x)
  x.bridge.optionCTick()
  await eventually(() => {
    expect(pushes(x)).toEqual(['reply trip: Next turn.', 'turn trip done: First turn.'])
  })
})

test('an unsent turn completion becomes a notice after restarting on an older relay', async () => {
  const { x } = await start()
  expect(await sessionReply(x, 'Result ready.')).toMatchObject({ ok: true })
  const store = x.bridge.ctx.store
  const insert = store.outboxAdd.bind(store)
  store.outboxAdd = (...args) => {
    if (args[1] === 'turn.push') throw new Error('temporary outbox failure')
    return insert(...args)
  }
  try {
    turnEnded(x)
    x.bridge.optionCTick()
  } finally {
    store.outboxAdd = insert
  }
  await x.stop()
  h = undefined
  const { x: restarted } = await start('normal-end', false, x.home)
  const tripPushes = () => pushes(restarted).filter((push) => /^(turn|reply) trip[ :]/.test(push))
  await eventually(() => expect(tripPushes()).toEqual(['reply trip: New replies in this thread.']))
  restarted.bridge.optionCTick()
  expect(restarted.bridge.ctx.store.kvKeys('turn_push_retry:')).toEqual([])
  expect(tripPushes()).toEqual(['reply trip: New replies in this thread.'])
})

test('a stale busy snapshot cannot hold a reply notification after supervisor loss', async () => {
  const { x } = await start()
  expect(await sessionReply(x, 'Result ready.')).toMatchObject({ ok: true })
  expect(x.bridge.ctx.turnPush?.owes('trip')).toBe(true)
  // The supervisor stops here. Its last workers.json stays on disk.
  const startMs = x.bridge.ctx.clock.now()
  try {
    for (const minutes of [11, 60, 1_440]) {
      setSystemTime(new Date(startMs + minutes * 60_000))
      x.bridge.optionCTick()
    }
  } finally {
    setSystemTime()
  }
  await quiet()
  expect(pushes(x)).toEqual(['turn trip -: Result ready.'])
})

test('a turn ending before its only reply is rejected does not request a push for it', async () => {
  const { x } = await start()
  const tr = x.bridge.ctx.transport
  const send = tr.sendDurable
  let entered!: () => void
  const sending = new Promise<void>((resolve) => {
    entered = resolve
  })
  let reject!: (e: Error) => void
  tr.sendDurable = (frame) => {
    if (frame.type !== 'reply' || frame.message.text !== 'Finished.') return send.call(tr, frame)
    entered()
    return new Promise((_, fail) => {
      reject = fail
    })
  }
  try {
    const result = sessionReply(x, 'Finished.')
    await sending
    turnEnded(x)
    x.bridge.optionCTick()
    reject(new Error('relay refused the reply'))
    expect(await result).toMatchObject({ ok: false })
    await quiet()
    expect(replies(x, 'trip').filter((r) => r.message.text === 'Finished.')).toHaveLength(0)
    expect(pushes(x)).toEqual([])
  } finally {
    tr.sendDurable = send
  }
})
