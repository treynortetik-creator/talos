// The trace of an SDK thread ("Behind the curtain", src/sdk-thread/trace.ts): what is kept and what is left out, the 4 KB cut, the
// diffs, the 0600 file, the roll at 5 MB, the seven-day retention and the paging the view uses.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SdkTraceItem, TRACE_RESULT_MAX_BYTES, TRACE_ROLL_BYTES } from '@talos-app/protocol'
import { cutBytes, editDiff, TraceStore, traceParts, tracePath } from '../../src/sdk-thread/trace.ts'

const dirs: string[] = []
const home = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-trace-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const asst = (...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', content } })
const user = (...content: unknown[]) => ({ type: 'user', message: { role: 'user', content } })
let t = Date.parse('2026-11-10T12:00:00.000Z')
const store = (h: string) => new TraceStore({ home: h, now: () => t })

describe('what the trace keeps', () => {
  it('keeps the assistant’s text, each tool call with its input, the result cut at 4 KB, and a turn’s end with its usage; thinking and the pointer are left out', () => {
    const big = 'é'.repeat(TRACE_RESULT_MAX_BYTES) // two bytes each
    const parts = [
      ...traceParts(asst({ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Reading the inbox.' })),
      ...traceParts(asst({ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/home/alex/a.txt' } })),
      ...traceParts(user({ type: 'tool_result', tool_use_id: 'tu1', content: big })),
      ...traceParts(
        user({ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: [{ type: 'text', text: 'boom' }] }),
      ),
      ...traceParts(user({ type: 'text', text: 'Talos: new message in this thread. Call read_inbound.' })),
      ...traceParts({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 1200,
        num_turns: 3,
        usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100 },
      }),
      ...traceParts({ type: 'system', subtype: 'init', session_id: 'x' }),
    ]
    expect(parts.map((p) => p.type)).toEqual([
      'assistant_message',
      'tool',
      'tool',
      'tool',
      'turn_result',
      'session_init',
    ])
    expect(parts[1]).toMatchObject({ toolName: 'Read', input: { file_path: '/home/alex/a.txt' } })
    const cut = parts[2] as unknown as { output: string; outputTruncated?: boolean }
    expect(Buffer.byteLength(cut.output)).toBeLessThanOrEqual(TRACE_RESULT_MAX_BYTES)
    expect(cut.outputTruncated).toBe(true)
    expect(cut.output).not.toContain('�') // never in the middle of a character
    expect(parts[3]).toMatchObject({ isError: true, output: 'boom', status: 'failed' })
    expect(parts[4]).toMatchObject({
      usage: { input: 5, output: 7, cacheRead: 100, cacheNew: 0 },
    })
  })

  it('keeps only the display text of local commands, with the same byte limit as assistant text', () => {
    const command = { type: 'system', subtype: 'local_command_output', session_id: 'omitted' }
    const content = 'x'.repeat(32 * 1024 - 1)
    expect(traceParts({ ...command, content: `${content}é` })).toEqual([
      { type: 'assistant_message', status: 'completed', text: content, truncated: true },
    ])
    expect(traceParts({ ...command, content: { text: 'unexpected' } })).toEqual([])
    expect(traceParts({ ...command, content: '' })).toEqual([])
    expect(traceParts({ ...command, subtype: 'status', content: 'unrelated' })).toEqual([])
  })

  it('shows a file edit as a diff: Edit, MultiEdit and Write', () => {
    expect(editDiff('Edit', { file_path: '/a/b.ts', old_string: 'x\ny', new_string: 'z' })).toBe(
      '--- a//a/b.ts\n+++ b//a/b.ts\n@@ edit 1 @@\n-x\n-y\n+z',
    )
    const multi = editDiff('MultiEdit', {
      file_path: 'f',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: 'c', new_string: 'd' },
      ],
    })
    expect(multi).toContain('@@ edit 1 @@\n-a\n+b')
    expect(multi).toContain('@@ edit 2 @@\n-c\n+d')
    expect(editDiff('Write', { file_path: 'n.txt', content: 'one\ntwo\n' })).toBe(
      '--- /dev/null\n+++ b/n.txt\n@@ new file @@\n+one\n+two',
    )
    expect(editDiff('Bash', { command: 'ls' })).toBeNull()
    expect(editDiff('Edit', { old_string: 'a', new_string: 'b' })).toBeNull()
    const tool = traceParts(
      asst({ type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: 'f', old_string: 'a', new_string: 'b' } }),
    )
    expect((tool[0] as { diff?: string }).diff).toContain('-a\n+b')
  })

  it('cuts text at a character boundary', () => {
    expect(cutBytes('abc', 10)).toEqual({ text: 'abc', truncated: false })
    expect(cutBytes('aéb', 2)).toEqual({ text: 'a', truncated: true })
  })
})

describe('the file', () => {
  it('is <home>/threads/<id>.trace.jsonl, 0600, one line per event, seq counting up and surviving a new store', () => {
    const h = home()
    const s = store(h)
    s.append('trip', asst({ type: 'text', text: 'one' }, { type: 'text', text: 'two' }))
    s.error('trip', 'the child exited')
    expect(statSync(tracePath(h, 'trip')).mode & 0o777).toBe(0o600)
    expect(statSync(join(h, 'threads')).mode & 0o777).toBe(0o700)
    const lines = readFileSync(tracePath(h, 'trip'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines.map((l) => [l.seq, l.type])).toEqual([
      [1, 'assistant_message'],
      [2, 'assistant_message'],
      [3, 'error'],
    ])
    expect(lines[0].at).toBe('2026-11-10T12:00:00.000Z')
    store(h).append('trip', asst({ type: 'text', text: 'three' }))
    expect(
      store(h)
        .read('trip')
        .map((e) => e.seq),
    ).toEqual([1, 2, 3, 4])
  })

  it('refuses a name that is not a thread id, and never follows a link planted at its place', () => {
    const h = home()
    store(h).append('../escape', asst({ type: 'text', text: 'x' }))
    expect(existsSync(join(h, 'escape.trace.jsonl'))).toBe(false)
    expect(existsSync(join(h, 'threads'))).toBe(false)
  })

  it('rolls at 5 MB: the full file becomes .1, a new one starts, and seq goes on; both are read, oldest first', () => {
    const h = home()
    const s = store(h)
    const text = 'x'.repeat(32 * 1024) // the largest text one event keeps
    for (let i = 0; i < 170; i++) s.append('trip', asst({ type: 'text', text }))
    expect(existsSync(`${tracePath(h, 'trip')}.1`)).toBe(true)
    expect(statSync(tracePath(h, 'trip')).size).toBeLessThanOrEqual(TRACE_ROLL_BYTES)
    const seqs = store(h)
      .read('trip')
      .map((e) => e.seq)
    expect(seqs).toEqual(Array.from({ length: 170 }, (_, i) => i + 1))
  })

  it('keeps the first new event after restarting with a torn trace line', () => {
    const h = home()
    const first = store(h)
    first.append('trip', asst({ type: 'text', text: 'before' }))
    first.close()
    writeFileSync(tracePath(h, 'trip'), '{"seq":2,"at":', { flag: 'a' })

    const restarted = store(h)
    restarted.append('trip', asst({ type: 'text', text: 'after' }))
    expect(restarted.page('trip', 1, 10).events).toMatchObject([{ text: 'after' }])
  })

  it('drops lines older than seven days, and a file with nothing left', () => {
    const h = home()
    const s = store(h)
    s.append('trip', asst({ type: 'text', text: 'old' }))
    t += 8 * 86_400_000
    s.append('trip', asst({ type: 'text', text: 'new' }))
    s.prune(['trip'])
    expect(
      store(h)
        .read('trip')
        .map((e) => (e as { text?: string }).text),
    ).toEqual(['new'])
    t += 8 * 86_400_000
    s.prune(['trip'])
    expect(existsSync(tracePath(h, 'trip'))).toBe(false)
    // a torn last line and a file that is not there are no trouble
    writeFileSync(tracePath(h, 'work'), '{"seq":1,"at":"2026-11-10T12:00:00.000Z","kind":"text"}\n{"seq":2,"at')
    expect(store(h).read('work').length).toBe(1)
    s.prune(['work', 'nobody'])
  })
})

describe('one event is never bigger than the view can take', () => {
  it('cuts the assistant text and a tool call’s input (and says so), so no event passes the frame limit', () => {
    const huge = 'x'.repeat(600_000)
    const parts = [
      ...traceParts(asst({ type: 'text', text: huge })),
      ...traceParts(
        asst({ type: 'tool_use', id: 'tu', name: 'Write', input: { file_path: '/a', content: huge, other: 'kept' } }),
      ),
    ]
    for (const p of parts) expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(100_000)
    expect(parts[0]).toMatchObject({ type: 'assistant_message', truncated: true })
    const call = parts[1] as unknown as { input: Record<string, unknown>; inputTruncated?: boolean }
    expect(call.inputTruncated).toBe(true)
    expect(String(call.input.other)).toBe('kept') // the short fields stay
  })
  it('leaves an ordinary event as it was', () => {
    const [t] = traceParts(asst({ type: 'text', text: 'short' }))
    expect(t).toEqual({ type: 'assistant_message', status: 'completed', text: 'short' })
  })
})

describe('the seven-day sweep by file', () => {
  it('prunes the trace of a thread that is no longer sdk (flipped to cli or removed) too: by the files in the folder, not by a list of ids', () => {
    const h = home()
    let t = Date.parse('2026-11-10T12:00:00.000Z')
    const s = new TraceStore({ home: h, now: () => t })
    s.append('gone', asst({ type: 'text', text: 'old' }))
    s.append('flipped', asst({ type: 'text', text: 'old' }))
    t += 8 * 86_400_000
    s.append('flipped', asst({ type: 'text', text: 'new' }))
    s.pruneAll()
    expect(existsSync(tracePath(h, 'gone'))).toBe(false) // nobody asked for it by id: it went all the same
    expect(s.read('flipped').map((e) => (e as { text?: string }).text)).toEqual(['new'])
  })
})

describe('the page the view reads', () => {
  it('serves new events after the previous cursor when retention emptied the trace', () => {
    const h = home()
    let now = Date.UTC(2026, 0, 1)
    const open = () => new TraceStore({ home: h, now: () => now })
    const first = open()
    first.error('trip', 'old event')
    const cursor = first.page('trip', 0, 10).next_seq
    expect(cursor).toBe(1)
    now += 8 * 86_400_000
    first.pruneAll()
    expect(first.read('trip')).toEqual([])
    first.close()

    // a second sweep over the empty trace does not lose the mark
    open().pruneAll()

    const restarted = open()
    restarted.error('trip', 'new event')
    expect(restarted.page('trip', cursor, 10).events).toMatchObject([{ text: 'new event' }])
  })

  it('is after_seq, at most limit events and at most maxBytes, with the seq to ask after next and whether more is kept', () => {
    const h = home()
    const s = store(h)
    for (let i = 1; i <= 5; i++) s.append('trip', asst({ type: 'text', text: `m${i}` }))
    expect(s.page('trip', 0, 2)).toMatchObject({ events: [{ seq: 1 }, { seq: 2 }], next_seq: 2, has_more: true })
    expect(s.page('trip', 2, 10)).toMatchObject({
      events: [{ seq: 3 }, { seq: 4 }, { seq: 5 }],
      next_seq: 5,
      has_more: false,
    })
    expect(s.page('trip', 5, 10)).toEqual({ events: [], next_seq: 5, has_more: false })
    const tiny = s.page('trip', 0, 10, 1)
    expect(tiny.events.length).toBe(1)
    expect(tiny.has_more).toBe(true)
    expect(s.page('nobody', 3, 10)).toEqual({ events: [], next_seq: 3, has_more: false })
  })
})

describe('what the trace says about the session’s start and a refused tool', () => {
  it('keeps init as the mode, the MCP server names and statuses, and whether the two channel tools were offered', () => {
    const parts = traceParts({
      type: 'system',
      subtype: 'init',
      session_id: 'x',
      cwd: '/home/alex/never',
      permissionMode: 'default',
      mcp_servers: [
        { name: 'talos-app', status: 'connected' },
        { name: 'other', status: 'failed' },
      ],
      tools: ['Read', 'mcp__talos-app__read_inbound'],
    })
    expect(parts).toEqual([
      {
        type: 'session_init',
        status: 'completed',
        permissionMode: 'default',
        mcpServers: [
          { name: 'talos-app', status: 'connected' },
          { name: 'other', status: 'failed' },
        ],
        hasReadInbound: true,
        hasReply: false,
      },
    ])
  })

  it('keeps the names of refused tools on a result, with the subtype and the turn count, and never an input', () => {
    const [r] = traceParts({
      type: 'result',
      subtype: 'success',
      num_turns: 4,
      permission_denials: [
        { tool_name: 'mcp__talos-app__reply', tool_use_id: 't', tool_input: { text: 'secret words' } },
      ],
    })
    expect(r).toMatchObject({ subtype: 'success', numTurns: 4, permissionDenials: ['mcp__talos-app__reply'] })
    expect(JSON.stringify(r)).not.toContain('secret words')
  })
})

describe('a turn the SDK reports as failed', () => {
  it('shows a failed turn in Behind the curtain when the SDK reports HTTP 429', async () => {
    const { toRow } = await import('../../../web/src/features/curtain/logic.ts')
    const s = store(home())
    s.append('trip', {
      type: 'result',
      subtype: 'success',
      terminal_reason: 'completed',
      is_error: false,
      api_error_status: 429,
    })
    const [event] = s.page('trip', 0, 10).events
    if (!event) throw new Error('missing turn result')
    const row = toRow(event, new Map(), new Map())
    expect(row.chip?.text).toBe('Failed')
  })
})

describe('an api_retry frame in the trace (issue 1661)', () => {
  const frame = (over: Record<string, unknown> = {}) => ({
    type: 'system',
    subtype: 'api_retry',
    attempt: 3,
    max_retries: 10,
    retry_delay_ms: 2000,
    error_status: 529,
    error: 'overloaded',
    session_id: 'x',
    uuid: 'u',
    ...over,
  })
  it('keeps the attempt, the limit, the delay, the status and the error word, and says nothing else', () => {
    expect(traceParts(frame())).toEqual([
      {
        type: 'api_retry',
        status: 'running',
        attempt: 3,
        maxRetries: 10,
        delayMs: 2000,
        errorStatus: 529,
        error: 'overloaded',
      },
    ])
  })
  it('a connection error has no status, and no_response is kept as a flag', () => {
    const [p] = traceParts(
      frame({ error_status: null, error: 'unknown', no_response: { waited_ms: 30000, retry_wait_ms: 1 } }),
    )
    expect(p).toMatchObject({ errorStatus: null, error: 'unknown', noResponse: true })
  })
  it('a hostile error word is not kept; a bad status or bad numbers degrade the one item, never the frame', () => {
    const [h] = traceParts(frame({ error: 'sk-ant-secret <script>alert(1)</script>'.repeat(50) }))
    expect(h).toMatchObject({ type: 'api_retry', error: 'unknown' })
    expect(JSON.stringify(h)).not.toContain('script')
    const [b] = traceParts(
      frame({ error_status: 99_999, attempt: -4, max_retries: Number.NaN, retry_delay_ms: 'soon' }),
    )
    expect(b).toMatchObject({ type: 'api_retry', errorStatus: null, attempt: 0, maxRetries: 0, delayMs: 0 })
    const [big] = traceParts(frame({ retry_delay_ms: 1e300 }))
    expect(big).toMatchObject({ delayMs: Number.MAX_SAFE_INTEGER })
    expect(SdkTraceItem.safeParse({ seq: 1, at: 'x', ...big }).success).toBe(true)
    const [o] = traceParts(frame({ error_status: 'boom', error: { x: 1 } }))
    expect(o).toMatchObject({ errorStatus: null, error: 'unknown' })
  })
})
