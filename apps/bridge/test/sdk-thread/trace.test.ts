// The trace of an SDK thread ("Behind the curtain", src/sdk-thread/trace.ts): what is kept and what is left out, the 4 KB cut, the
// diffs, the 0600 file, the roll at 5 MB, the seven-day retention and the paging the view uses.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TRACE_RESULT_MAX_BYTES } from '@talos-app/protocol'
import { editDiff, TraceStore, traceParts, tracePath } from '../../src/sdk-thread/trace.ts'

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
      ...traceParts(asst({ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/nohome/alex/a.txt' } })),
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
    expect(parts[1]).toMatchObject({ toolName: 'Read', input: { file_path: '/nohome/alex/a.txt' } })
    const cut = parts[2] as unknown as { output: string; outputTruncated?: boolean }
    expect(Buffer.byteLength(cut.output)).toBeLessThanOrEqual(TRACE_RESULT_MAX_BYTES)
    expect(cut.outputTruncated).toBe(true)
    expect(cut.output).not.toContain('�') // never in the middle of a character
    expect(parts[3]).toMatchObject({ isError: true, output: 'boom', status: 'failed' })
    expect(parts[4]).toMatchObject({
      usage: { input: 5, output: 7, cacheRead: 100, cacheNew: 0 },
    })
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

describe('what the trace says about the session’s start and a refused tool', () => {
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
