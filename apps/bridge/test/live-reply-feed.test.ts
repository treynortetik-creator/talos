// The agent's reply on its way to the app while it is written (session/live-reply-feed.ts, #1720). The supervisor keeps a small file; the
// bridge sends `reply.partial` from it, gated on the relay's reply-partial/1 and on Main being on the SDK, and sends nothing late once the
// real message has gone. Part one uses a stand-in context; part two is the real bridge and the real reply tool on the fake relay.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPLY_PARTIAL_FEATURE } from '@talos-app/protocol'
import { liveReplyPath, ThreadLiveReplies, threadLiveReplyOwners } from '../src/sdk-thread/live-reply.ts'
import { LiveReplyFeed } from '../src/session/live-reply-feed.ts'
import { type Harness, startHarness } from './helpers.ts'

const homes: string[] = []
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true })
})

const THREADS: Array<{ id: string; name: string; kind: string; archived?: boolean }> = [
  { id: 'general', name: 'general', kind: 'chat' },
  { id: 'old', name: 'old', kind: 'chat', archived: true },
]

function world(opts: { sdk?: boolean; features?: string[] } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-livereply-')))
  homes.push(home)
  mkdirSync(join(home, 'threads'), { recursive: true })
  let now = 1_000_000
  const sent: Record<string, unknown>[] = []
  const timers: Array<{ at: number; fn: () => void }> = []
  const ctx = {
    mode: 'live',
    env: { mainSdk: opts.sdk ?? true },
    paths: { home },
    clock: {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        const t = { at: now + ms, fn }
        timers.push(t)
        return t
      },
      clearTimeout: (t: { at: number; fn: () => void }) => void timers.splice(timers.indexOf(t) >>> 0, 1),
    },
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      thread: (id: string) => THREADS.find((t) => t.id === id),
      config: { dedicated: { enabled: true }, default_thread: 'general', threads: THREADS },
    },
    transport: { sendEphemeral: (f: Record<string, unknown>) => void sent.push(f) },
  } as never
  const feed = new LiveReplyFeed(ctx)
  feed.setRelayFeatures(opts.features ?? [REPLY_PARTIAL_FEATURE])
  const write = (o: Record<string, unknown> = {}) =>
    writeFileSync(
      liveReplyPath(home),
      JSON.stringify({ key: 'toolu_1', thread: 'general', text: 'Hel', started_at: now, done: false, ...o }),
    )
  const advance = (ms: number) => {
    now += ms
    for (const t of timers.filter((x) => x.at <= now)) {
      timers.splice(timers.indexOf(t), 1)
      t.fn()
    }
  }
  const frames = () => sent.filter((f) => f.type === 'reply.partial')
  return { home, feed, write, advance, frames, now: () => now }
}

describe('what is sent, and when', () => {
  test('replies to two threads in one message are kept apart: a refused one withdraws its own thread only, a file that goes withdraws both', () => {
    THREADS.push({ id: 'trip', name: 'trip', kind: 'chat' })
    try {
      const w = world()
      w.write({ key: 'toolu_a', thread: 'general', text: 'For general' })
      w.feed.tick()
      w.write({ key: 'toolu_b', thread: 'trip', text: 'For trip' })
      w.feed.tick()
      w.feed.noteReplyRefused('general')
      expect(w.frames().filter((f) => f.state === 'gone')).toEqual([
        expect.objectContaining({ thread_id: 'general', key: 'toolu_a' }),
      ])
      unlinkSync(liveReplyPath(w.home))
      w.feed.tick()
      expect(
        w
          .frames()
          .filter((f) => f.state === 'gone')
          .map((f) => f.thread_id),
      ).toEqual(['general', 'trip'])
    } finally {
      THREADS.pop()
    }
  })
})

describe('threads with their own session', () => {
  test('two write at once: nothing mixes, a thread id it may not post to shows nothing, and no file stays', () => {
    const own = ['trip', 'taxes'].map((id) => ({ id, name: id, kind: 'chat', session: 'dedicated' }))
    THREADS.push(...own) // the last test that reads this list
    const w = world()
    const writers = new ThreadLiveReplies({ home: w.home, now: w.now })
    const say = (from: string, event: unknown) =>
      writers.onMessage(from, { type: 'stream_event', parent_tool_use_id: null, event })
    const write = (from: string, to: string) => {
      const content_block = { type: 'tool_use', id: `toolu_${from}`, name: 'mcp__talos-app__reply' }
      say(from, { type: 'content_block_start', index: 0, content_block })
      const delta = { type: 'input_json_delta', partial_json: `{"thread_id":"${to}","text":"by ${from}` }
      say(from, { type: 'content_block_delta', index: 0, delta })
    }
    write('trip', 'trip')
    write('taxes', 'taxes')
    w.feed.tick()
    const got = w.frames().map((f) => `${f.thread_id} ${f.text}`)
    expect(got.sort()).toEqual(['taxes by taxes', 'trip by trip'])
    const gone = () => w.frames().flatMap((f) => (f.state === 'gone' ? [f.thread_id] : []))
    w.write({ key: 'toolu_main', thread: 'trip' }) // Main writes there too: the row stays with who has it
    w.feed.tick()
    expect(w.frames().filter((f) => f.key === 'toolu_main')).toEqual([])
    Object.assign(own[1] as object, { archived: true }) // archived while it is written
    w.feed.tick()
    expect(gone()).toEqual(['taxes'])
    writers.end('trip')
    w.feed.tick()
    write('trip', 'taxes') // not its own thread
    w.feed.tick()
    expect(w.frames().filter((f) => f.text === 'by trip')).toHaveLength(1)
    w.write({ key: 'toolu_main', thread: 'trip', pid: 2 ** 22 + 17 }) // the supervisor that wrote it died
    w.feed.tick()
    w.feed.tick()
    expect(gone()).toEqual(['taxes', 'trip', 'trip'])
    writers.stop()
    expect(threadLiveReplyOwners(w.home)).toEqual([])
  })
})

describe('through the real bridge and the real reply tool', () => {
  /** What the bridge handed to the transport, seen at once: a frame still on the wire is not yet at the relay. */
  const partials: Record<string, unknown>[] = []
  afterEach(() => void partials.splice(0))
  const start = async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1', 'thread-sessions/1', REPLY_PARTIAL_FEATURE] } })
    const t = h.bridge.ctx.transport
    const was = t.sendEphemeral.bind(t)
    t.sendEphemeral = (f) => {
      if (f.type === 'reply.partial') partials.push(f as unknown as Record<string, unknown>)
      return was(f)
    }
    ;(h.bridge.ctx.env as { mainSdk: boolean }).mainSdk = true // Main on the SDK (set from the supervisor's launch environment)
    return h
  }
  const live = (h2: Harness, o: Record<string, unknown>) => {
    mkdirSync(join(h2.home, 'threads'), { recursive: true })
    writeFileSync(
      liveReplyPath(h2.home),
      JSON.stringify({
        key: 'toolu_9',
        thread: 'general',
        text: 'Half',
        started_at: Date.now() - 100,
        done: false,
        ...o,
      }),
    )
    h2.bridge.ctx.session.pollMain()
  }
  test('the relay lists the feature, the partial goes out, the real message follows it and nothing comes after', async () => {
    const h2 = await start()
    live(h2, {})
    await h2.relay.expectFrame('reply.partial', (f) => f.text === 'Half' && f.state === 'writing', {
      direction: 'from_bridge',
    })
    const res = await h2.bridge.callTool('reply', { thread_id: 'general', text: 'Half an answer, now whole.' })
    expect(res.isError).toBeFalsy()
    await h2.relay.expectFrame('reply', (f) => f.message.text === 'Half an answer, now whole.', {
      direction: 'from_bridge',
    })
    live(h2, { text: 'Half an answer, now whole.', done: true })
    expect(partials.map((f) => f.text)).toEqual(['Half']) // the completed text, written after the reply went, is not sent
  })

  test('a refused reply (no text) makes the partial gone', async () => {
    const h2 = await start()
    live(h2, {})
    await h2.relay.expectFrame('reply.partial', (f) => f.state === 'writing', { direction: 'from_bridge' })
    const res = await h2.bridge.callTool('reply', { thread_id: 'general', text: '' })
    expect(res.isError).toBe(true)
    await h2.relay.expectFrame('reply.partial', (f) => f.state === 'gone' && f.key === 'toolu_9', {
      direction: 'from_bridge',
    })
  })
})
