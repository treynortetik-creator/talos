import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TraceStore, traceParts, tracePath } from '../../src/sdk-thread/trace.ts'
import { testTempDir } from '../temp-dirs.ts'

const home = () => {
  return realpathSync(testTempDir('talos-trace-'))
}

const asst = (...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', content } })
let t = Date.parse('2026-11-10T12:00:00.000Z')
const store = (h: string) => new TraceStore({ home: h, now: () => t })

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
    const target = join(h, 'owner-notes')
    writeFileSync(target, 'private')
    mkdirSync(join(h, 'threads'))
    symlinkSync(target, tracePath(h, 'trip'))
    store(h).append('trip', asst({ type: 'text', text: 'x' }))
    expect(readFileSync(target, 'utf8')).toBe('private')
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
    writeFileSync(tracePath(h, 'work'), '{"seq":1,"at":"2026-11-10T12:00:00.000Z","type":"text"}\n{"seq":2,"at')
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
