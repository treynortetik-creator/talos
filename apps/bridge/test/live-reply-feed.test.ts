// The agent's reply on its way to the app while it is written (session/live-reply-feed.ts, #1720). The supervisor keeps a small file; the
// bridge sends `reply.partial` from it, gated on the relay's reply-partial/1 and on Main being on the SDK, and sends nothing late once the
// real message has gone. Part one uses a stand-in context; part two is the real bridge and the real reply tool on the fake relay.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPLY_PARTIAL_FEATURE, REPLY_PIECES_FEATURE } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { LiveReply, liveReplyPath, ThreadLiveReplies, threadLiveReplyOwners } from '../src/sdk-thread/live-reply.ts'
import { LiveReplyFeed, WHOLE_EVERY_MS } from '../src/session/live-reply-feed.ts'
import { tempHome } from './helpers.ts'

const THREADS: Array<{ id: string; name: string; kind: string; archived?: boolean }> = [
  { id: 'general', name: 'general', kind: 'chat' },
]

function world() {
  const home = tempHome('talos-livereply-')
  mkdirSync(join(home, 'threads'), { recursive: true })
  const clock = fakeClock()
  const sent: Record<string, unknown>[] = []
  const ctx = {
    mode: 'live',
    env: { mainSdk: true },
    paths: { home },
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      thread: (id: string) => THREADS.find((t) => t.id === id),
      config: { dedicated: { enabled: true }, default_thread: 'general', threads: THREADS },
    },
    transport: { sendEphemeral: (f: Record<string, unknown>) => void sent.push(f) },
  } as never
  const feed = new LiveReplyFeed(ctx)
  feed.setRelayFeatures([REPLY_PARTIAL_FEATURE])
  const write = (o: Record<string, unknown> = {}) =>
    writeFileSync(
      liveReplyPath(home),
      JSON.stringify({ key: 'toolu_1', thread: 'general', text: 'Hel', started_at: clock.now(), done: false, ...o }),
    )
  const frames = () => sent.filter((f) => f.type === 'reply.partial')
  return { home, feed, write, frames, now: clock.now, advance: clock.advance }
}

test('empty text leaves the first word unthrottled and the last reply visible until a silent reply withdraws it', () => {
  const w = world()
  const live = new LiveReply(w)
  const emit = (index: number, event: object) => live.onMessage({ type: 'stream_event', event: { index, ...event } })
  const delta = (index: number, partial_json: string) =>
    emit(index, { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } })
  const start = (index: number) => {
    const content_block = { type: 'tool_use', name: 'mcp__talos-app__reply', id: `toolu_${index}` }
    emit(index, { type: 'content_block_start', content_block })
    delta(index, '{"thread_id":"general","text":"')
    w.feed.tick()
  }
  start(1)
  expect(existsSync(liveReplyPath(w.home))).toBe(false)
  expect(w.frames()).toEqual([])
  w.advance(30)
  delta(1, 'Hello')
  w.feed.tick()
  expect(w.frames().map((f) => f.text)).toEqual(['Hello'])
  delta(1, '"}')
  emit(1, { type: 'content_block_stop' })
  w.advance(250)
  start(2)
  expect(w.frames().at(-1)).toMatchObject({ key: 'toolu_1', text: 'Hello' })
  delta(2, '","silent":true}')
  emit(2, { type: 'content_block_stop' })
  w.feed.tick()
  expect(w.frames().at(-1)?.state).toBe('gone')
})

test('only what was added goes out, and the whole text after 5 s and when a screen asks for it', () => {
  const w = world()
  w.feed.setRelayFeatures([REPLY_PARTIAL_FEATURE, REPLY_PIECES_FEATURE])
  w.feed.setOpen(['general'], false)
  const started_at = w.now()
  const say = (text: string, wait: number) => {
    w.advance(wait)
    w.write({ text, started_at })
    w.feed.tick()
    return w.frames().at(-1)
  }
  const first = say('One', 0)
  expect(say('One two', 200)).toMatchObject({ text: ' two', onto: first?.id })
  expect(say('One two three', WHOLE_EVERY_MS)).toMatchObject({ text: 'One two three' })
  expect(say('One two three four', 200)?.text).toBe(' four')
  w.advance(200)
  w.feed.setOpen(['general'], false)
  expect(w.frames().at(-1)).toMatchObject({ text: 'One two three four' })
  expect(w.frames().at(-1)?.onto).toBeUndefined()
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
