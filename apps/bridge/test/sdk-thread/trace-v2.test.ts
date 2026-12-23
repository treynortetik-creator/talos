// Trace v2 (src/sdk-thread/trace.ts): the file keeps SdkTraceItem lines (type, status, seq), a tool item carries its ask's state, and
// streamed text is folded through the coalescer: held in memory while it streams, kept once, as the finished message (or as an
// interrupted one when the stream breaks). One test replays the recorded fixtures through the store end to end.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SdkTraceItem, type SdkTraceItemT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { TraceStore, tracePath } from '../../src/sdk-thread/trace.ts'
import { replayFixture } from './fixture-replay.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-trace2-')))
  dirs.push(home)
  const clock = fakeClock()
  const store = new TraceStore({ home, now: () => clock.now(), clock, flushMs: 50 })
  return { home, clock, store }
}
const lines = (home: string, thread = 'main') =>
  readFileSync(tracePath(home, thread), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
const delta = (id: string, index: number, text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
  message_id: id,
})
const start = (id: string) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } })
const asst = (id: string, ...content: unknown[]) => ({ type: 'assistant', message: { id, role: 'assistant', content } })

describe('a tool item carries the state of its ask', () => {
  it('writes the ask as an approval_request, then the answer, and the tool result carries the answer', () => {
    const { home, store } = setup()
    store.append(
      'main',
      asst('m1', { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'a', content: 'x' } }),
    )
    store.approval('main', { requestId: 'req1', toolUseId: 'tu1', tool: 'Write', state: 'pending', prompt: 'Write a?' })
    store.approval('main', { requestId: 'req1', toolUseId: 'tu1', tool: 'Write', state: 'accept' })
    store.append('main', {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
    })
    const ls = lines(home)
    expect(ls.map((l) => [l.type, l.status])).toEqual([
      ['tool', 'running'],
      ['approval_request', 'waiting'],
      ['approval_request', 'completed'],
      ['tool', 'completed'],
    ])
    expect(ls[2]).toMatchObject({ requestId: 'req1', toolUseId: 'tu1', tool: 'Write', decision: 'accept' })
    expect(ls[3]).toMatchObject({ approval: 'accept' })
    for (const l of ls) SdkTraceItem.parse(l)
  })
})

describe('partial text is folded', () => {
  it('holds streamed text in memory (a few updates, nothing in the file) until the finished message, which is kept once', () => {
    const { home, clock, store } = setup()
    store.append('main', start('m1'))
    for (const d of ['He', 'llo', ', ', 'world']) {
      store.append('main', delta('m1', 0, d))
      clock.advance(5)
    }
    expect(store.live('main')).toEqual([])
    clock.advance(50)
    expect(store.live('main')).toMatchObject([
      { type: 'assistant_message', status: 'running', streaming: true, text: 'Hello, world' },
    ])
    store.append('main', delta('m1', 0, '!'))
    expect(() => lines(home)).toThrow() // nothing kept yet
    store.append('main', asst('m1', { type: 'text', text: 'Hello, world!' }))
    expect(store.live('main')).toEqual([])
    const ls = lines(home)
    expect(ls).toHaveLength(1)
    expect(ls[0]).toMatchObject({ type: 'assistant_message', status: 'completed', text: 'Hello, world!' })
  })

  it('keeps a stream that broke as an interrupted message, cut at the size cap, before the error', () => {
    const { home, store } = setup()
    store.append('main', start('m1'))
    store.append('main', delta('m1', 0, 'é'.repeat(40_000))) // 80 KB
    store.error('main', 'child died')
    const ls = lines(home)
    expect(ls.map((l) => [l.type, l.status])).toEqual([
      ['assistant_message', 'interrupted'],
      ['error', 'failed'],
    ])
    const text = ls[0]?.text as string
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32 * 1024)
    expect(ls[0]).toMatchObject({ truncated: true })
    SdkTraceItem.parse(ls[0])
    expect(store.live('main')).toEqual([])
  })
})

describe('a recorded fixture, replayed into the store', () => {
  async function play(name: string, store: TraceStore, clock: { advance(ms: number): void }) {
    let lastTool = ''
    for await (const m of replayFixture(name)) {
      const x = m as unknown as {
        type?: string
        tool?: string
        answer?: string
        message?: { content?: Array<{ type: string; id?: string }> }
      }
      if (x.type === 'assistant')
        for (const b of x.message?.content ?? []) if (b.type === 'tool_use') lastTool = b.id ?? ''
      if ((x.type as string) === 'fixture_ask') {
        store.approval('main', {
          requestId: `req-${lastTool}`,
          toolUseId: lastTool,
          tool: x.tool ?? '',
          state: 'pending',
        })
        store.approval('main', {
          requestId: `req-${lastTool}`,
          toolUseId: lastTool,
          tool: x.tool ?? '',
          state: x.answer === 'allow' ? 'accept' : 'decline',
        })
      }
      store.append('main', m)
      clock.advance(10)
    }
    clock.advance(100) // the coalescer's window
  }
  const items = (store: TraceStore): SdkTraceItemT[] => store.read('main').map((e) => SdkTraceItem.parse(e))

  it('a tool ask is the call, the ask and its answer, the result carrying the answer, then the reply', async () => {
    const { store, clock } = setup()
    await play('tool-ask', store, clock)
    const it2 = items(store)
    expect(it2.map((i) => i.type)).toEqual([
      'session_init',
      'tool',
      'approval_request',
      'approval_request',
      'tool',
      'assistant_message',
      'turn_result',
    ])
    expect(it2[1]).toMatchObject({ toolName: 'Write', status: 'running' })
    expect(it2[3]).toMatchObject({ decision: 'accept', status: 'completed' })
    expect(it2[4]).toMatchObject({ status: 'completed', approval: 'accept' })
    expect(it2[5]).toMatchObject({ text: 'Done.' })
  })
})
