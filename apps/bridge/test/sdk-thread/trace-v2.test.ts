// Trace v2 (src/sdk-thread/trace.ts): the file keeps SdkTraceItem lines (type, status, seq), a tool item carries its ask's state, and
// streamed text is folded through the coalescer: held in memory while it streams, kept once, as the finished message (or as an
// interrupted one when the stream breaks). One test replays the recorded fixtures through the store end to end.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SdkTraceItem, type SdkTraceItemT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { livePath, TraceStore, tracePath } from '../../src/sdk-thread/trace.ts'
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

describe('the file holds SdkTraceItem lines', () => {
  it('writes type and status with seq, and every line parses as an SdkTraceItem', () => {
    const { home, store } = setup()
    store.append('main', asst('m1', { type: 'text', text: 'hi' }))
    store.append('main', asst('m2', { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }))
    store.append('main', {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'no' }] },
    })
    store.error('main', 'boom')
    const ls = lines(home)
    expect(ls.map((l) => l.type)).toEqual(['assistant_message', 'tool', 'tool', 'error'])
    expect(ls.every((l) => !('kind' in l))).toBe(true)
    expect(ls.map((l) => l.status)).toEqual(['completed', 'running', 'failed', 'failed'])
    for (const l of ls) SdkTraceItem.parse(l)
    expect(store.read('main').map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })

  it('still reads a line written before v2 (kind, no type) as an item, and seq goes on from it', () => {
    const { home, store } = setup()
    store.append('main', asst('m1', { type: 'text', text: 'new' })) // makes the folder
    writeFileSync(
      tracePath(home, 'main'),
      `${JSON.stringify({ seq: 1, at: '2026-12-04T10:00:00.000Z', kind: 'text', text: 'old' })}\n${JSON.stringify({ seq: 2, at: '2026-12-04T10:00:01.000Z', kind: 'result', subtype: 'success', is_error: false, permission_denials: [], usage: { input_tokens: 1, output_tokens: 2 } })}\n`,
    )
    const fresh = new TraceStore({ home, now: () => Date.now() })
    expect(fresh.read('main').map((e) => [e.seq, e.type])).toEqual([
      [1, 'assistant_message'],
      [2, 'turn_result'],
    ])
    fresh.error('main', 'x')
    expect(fresh.read('main').map((e) => e.seq)).toEqual([1, 2, 3])
  })
})

describe('every kind the trace writes is one valid item', () => {
  it('keeps init, an edit diff, a cut failed result, the turn end and an error, each parsing, in order', () => {
    const { home, store } = setup()
    store.append('main', {
      type: 'system',
      subtype: 'init',
      permissionMode: 'default',
      tools: ['mcp__talos__read_inbound'],
      mcp_servers: [{ name: 'talos', status: 'connected' }],
    })
    store.append(
      'main',
      asst('m1', {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'Edit',
        input: { file_path: '/home/alex/a.ts', old_string: 'a', new_string: 'b' },
      }),
    )
    store.append('main', {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'x'.repeat(5000) }],
      },
    })
    store.append('main', {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 1200,
      num_turns: 2,
      total_cost_usd: 0.03,
      permission_denials: [{ tool_name: 'Bash' }],
      usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 8 },
    })
    store.error('main', 'child died')
    const items = lines(home).map((l) => SdkTraceItem.parse(l))
    expect(items.map((i) => i.type)).toEqual(['session_init', 'tool', 'tool', 'turn_result', 'error'])
    expect((items[1] as { diff?: string }).diff).toContain('-a')
    expect(items[2]).toMatchObject({ status: 'failed', isError: true, outputTruncated: true })
    expect(items[3]).toMatchObject({ permissionDenials: ['Bash'], costUsd: 0.03, usage: { input: 5, cacheNew: 8 } })
    expect(items[4]).toMatchObject({ status: 'failed', text: 'child died' })
  })
})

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

  it('a call written after its ask was answered carries it too, and a call with no ask carries none', () => {
    const { home, store } = setup()
    store.approval('main', { requestId: 'req1', toolUseId: 'tu1', tool: 'Bash', state: 'decline' })
    store.append('main', asst('m1', { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }))
    store.append('main', asst('m2', { type: 'tool_use', id: 'tu2', name: 'Read', input: {} }))
    const tools = lines(home).filter((l) => l.type === 'tool')
    expect(tools[0]).toMatchObject({ toolUseId: 'tu1', approval: 'decline' })
    expect('approval' in (tools[1] as object)).toBe(false)
  })
})

describe('an ask is keyed by its requestId', () => {
  it('an ask with no toolUseId (an elicitation) is one valid item and touches no tool call', () => {
    const { home, store } = setup()
    store.approval('main', { requestId: 'req-e', state: 'pending', prompt: 'A form?' })
    store.append('main', asst('m1', { type: 'tool_use', id: 'tu1', name: 'Read', input: {} }))
    const ls = lines(home)
    const ask = SdkTraceItem.parse(ls[0])
    expect(ask).toMatchObject({ type: 'approval_request', requestId: 'req-e', status: 'waiting' })
    expect('toolUseId' in (ls[0] as object)).toBe(false)
    expect('approval' in (ls[1] as object)).toBe(false)
  })

  it('a page names an ask item by its type in `kind`, as it does every other item', () => {
    const { store } = setup()
    store.approval('main', { requestId: 'r1', tool: 'Bash', state: 'pending' })
    expect(store.page('main', 0, 10).events.map((e) => e.kind)).toEqual(['approval_request'])
  })

  it('two asks on one tool call keep their own requestIds', () => {
    const { home, store } = setup()
    store.approval('main', { requestId: 'r1', toolUseId: 'tu1', tool: 'Bash', state: 'pending' })
    store.approval('main', { requestId: 'r2', toolUseId: 'tu1', tool: 'Bash', state: 'accept' })
    expect(lines(home).map((l) => l.requestId)).toEqual(['r1', 'r2'])
  })
})

describe('partial text is folded', () => {
  it('clearing one session discards its buffered text before the next flush', () => {
    const { home, store, clock } = setup()
    for (const thread of ['main', 'trip']) {
      store.append(thread, start('m1'))
      store.append(thread, delta('m1', 0, thread))
    }
    store.clearLive('main')
    clock.advance(100)
    expect(existsSync(livePath(home, 'main'))).toBe(false)
    expect(store.live('trip')).toMatchObject([{ text: 'trip' }])
  })

  it('overlapping message starts still settle both completed messages', () => {
    const { home, store, clock } = setup()
    for (const id of ['m1', 'm2']) {
      store.append('main', start(id))
      store.append('main', delta(id, 0, id))
    }
    clock.advance(100)
    for (const id of ['m1', 'm2']) store.append('main', asst(id, { type: 'text', text: id }))
    expect(existsSync(livePath(home, 'main'))).toBe(false)
    expect(lines(home).map((l) => l.text)).toEqual(['m1', 'm2'])
  })

  it('an unanswered tool call never carries a previous turn’s decision', () => {
    const { home, store } = setup()
    store.approval('main', { requestId: 'r', toolUseId: 'tu1', state: 'decline' })
    store.append('main', { type: 'result', subtype: 'success' })
    store.append('main', asst('m2', { type: 'tool_use', id: 'tu1', name: 'Read', input: {} }))
    expect(lines(home).at(-1)).not.toHaveProperty('approval')
  })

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

  it('a turn’s end keeps any text still streaming as interrupted', () => {
    const { home, store } = setup()
    store.append('main', start('m1'))
    store.append('main', delta('m1', 0, 'half'))
    store.append('main', { type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} })
    expect(lines(home).map((l) => [l.type, l.status])).toEqual([
      ['assistant_message', 'interrupted'],
      ['turn_result', 'failed'],
    ])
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

  it('a plain turn is the session start, one message with the whole reply, and the turn end', async () => {
    const { store, clock } = setup()
    await play('simple', store, clock)
    const it2 = items(store)
    expect(it2.map((i) => i.type)).toEqual(['session_init', 'assistant_message', 'turn_result'])
    expect(it2[1]).toMatchObject({ text: 'Hello, nice to meet you!', status: 'completed' })
    expect(it2.map((i) => i.seq)).toEqual([1, 2, 3])
    expect(store.live('main')).toEqual([])
  })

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

  it('a crash leaves the half sentence as an interrupted message once the child’s end is told', async () => {
    const { store, clock } = setup()
    await play('crash', store, clock)
    expect(store.live('main')).toMatchObject([{ text: 'The sea st', streaming: true }])
    store.error('main', 'child died')
    const it2 = items(store)
    expect(it2.map((i) => [i.type, i.status])).toEqual([
      ['session_init', 'completed'],
      ['assistant_message', 'interrupted'],
      ['error', 'failed'],
    ])
    expect(it2[1]).toMatchObject({ text: 'The sea st' })
  })
})

describe('an api_retry frame is a line of the file', () => {
  it('is written as an api_retry item that parses as an SdkTraceItem, and a hostile frame still does', () => {
    const { home, store } = setup()
    store.append('main', {
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status: 503,
      error: 'server_error',
    })
    store.append('main', {
      type: 'system',
      subtype: 'api_retry',
      attempt: 'x',
      error_status: 1e9,
      error: 'a'.repeat(5000),
    })
    const ls = lines(home)
    expect(ls.map((l) => l.type)).toEqual(['api_retry', 'api_retry'])
    for (const l of ls) SdkTraceItem.parse(l)
    expect(ls[1]).toMatchObject({ errorStatus: null, error: 'unknown', attempt: 0 })
  })
})

describe('a tool input that was cut says so', () => {
  it('marks a shortened list of tool inputs as truncated', () => {
    const { store } = setup()
    const files = Array.from({ length: 201 }, (_, i) => `note-${i}.txt`)
    store.append('main', asst('m1', { type: 'tool_use', id: 't1', name: 'read_files', input: { files } }))
    const [tool] = store.page('main', 0, 1).events
    expect(tool).toBeDefined()
    const kept = (tool as unknown as { input: { files: string[] } }).input.files
    expect(
      kept.length === files.length || (tool as unknown as { inputTruncated?: boolean }).inputTruncated === true,
    ).toBe(true)
  })

  it('leaves a list at the limit whole and unmarked', () => {
    const { store } = setup()
    const files = Array.from({ length: 200 }, (_, i) => `note-${i}.txt`)
    store.append('main', asst('m1', { type: 'tool_use', id: 't1', name: 'read_files', input: { files } }))
    const [tool] = store.page('main', 0, 1).events as unknown as Array<{
      input: { files: string[] }
      inputTruncated?: boolean
    }>
    expect(tool!.input.files).toHaveLength(200)
    expect(tool!.inputTruncated).toBeUndefined()
  })
})

describe('a deeply nested tool input', () => {
  it('marks input nested ten levels deep as truncated', () => {
    const { store } = setup()
    let input: unknown = 'bottom'
    for (let i = 0; i < 10; i++) input = { next: input }
    store.append('main', asst('m1', { type: 'tool_use', id: 't1', name: 'deep', input }))
    const [tool] = store.page('main', 0, 1).events as unknown as Array<{ inputTruncated?: boolean }>
    expect(tool!.inputTruncated).toBe(true)
  })
})
