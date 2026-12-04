// Why a thread session's agent stopped, from the end of its transcript (router/stop-reason.ts). The new samples in
// test/fixtures/transcripts are made-up content in Claude Code 2.1.332's record shapes (the same keys, kinds and order a real run
// writes; every block record carries the reply's final stop_reason): open-ask-question, trailing-question, tool-no-result,
// repeated-tool-call, turn-cut and normal-end. The older samples (refusal, real-run-overloaded, usage-limit) are real records.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CUT_QUIET_MS,
  callHash,
  classifyStop,
  endsWithQuestion,
  REPEAT_BUSY_N,
  REPEAT_N,
  STUCK_MS,
  type StopInput,
  type StopReason,
  stopLabel,
} from '../src/router/stop-reason.ts'

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const fixture = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
const rows = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>)
const lines = (rs: Record<string, unknown>[]) => rs.map((r) => JSON.stringify(r))
const quiet = { quietMs: 5_000 }
const of = (name: string, input: StopInput = quiet): StopReason => classifyStop(fixture(name), input)

/** The fixture with its last conversation record changed. */
function lastPatched(name: string, patch: (r: Record<string, unknown>) => void): string[] {
  const rs = rows(fixture(name))
  for (let i = rs.length - 1; i >= 0; i--) {
    const r = rs[i] as Record<string, unknown>
    if (r.type === 'user' || r.type === 'assistant') {
      patch(r)
      break
    }
  }
  return lines(rs)
}
const textOf = (r: Record<string, unknown>) =>
  (r.message as { content: { text: string }[] }).content[0] as { text: string }

describe('each sample, one answer', () => {
  test('an open AskUserQuestion: question (ask)', () => {
    expect(of('open-ask-question')).toMatchObject({ kind: 'question', how: 'ask' })
  })
  test('a reply that ends by asking: question (text)', () => {
    expect(of('trailing-question')).toMatchObject({ kind: 'question', how: 'text' })
  })
  test('a tool call with no result: nothing inside the stuck window (look again when it ends), stuck after it', () => {
    expect(of('tool-no-result', { quietMs: 60_000 })).toEqual({ kind: 'none', recheckInMs: STUCK_MS - 60_000 })
    expect(of('tool-no-result', { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'tool' })
  })
  test('a tool call with no result in a session that exited: stuck at once', () => {
    expect(of('tool-no-result', { quietMs: 0, exited: true })).toMatchObject({ kind: 'stuck', how: 'tool' })
  })
  test('the same call and result twelve times: stuck (repeat), keyed by the first call of the run', () => {
    const r = of('repeated-tool-call')
    expect(r).toMatchObject({ kind: 'stuck', how: 'repeat', count: REPEAT_N })
    const firstCall = rows(fixture('repeated-tool-call')).find((x) => x.type === 'assistant')
    expect(r.kind === 'stuck' && r.uuid).toBe(firstCall?.uuid as string)
  })
  test('a reply cut off partway: stuck (cut)', () => {
    expect(of('turn-cut', { quietMs: CUT_QUIET_MS })).toMatchObject({ kind: 'stuck', how: 'cut' })
  })
  test('a normal end: none (a question mark mid-reply is not a question)', () => {
    expect(of('normal-end')).toEqual({ kind: 'none' })
  })
  test('a refusal and an API error keep their kinds; a usage limit is none (its own path)', () => {
    expect(stopLabel(of('refusal'))).toBe('refused')
    expect(stopLabel(of('real-run-overloaded'))).toBe('error:servers')
    expect(stopLabel(of('auth-failed'))).toBe('error:auth')
    expect(of('usage-limit')).toMatchObject({ kind: 'none' })
  })
  test('an empty or unreadable file: none', () => {
    expect(classifyStop([], quiet)).toEqual({ kind: 'none' })
    expect(classifyStop(['{not json', ''], quiet)).toEqual({ kind: 'none' })
  })
})

describe('the question rule', () => {
  test('the last paragraph must end in ?, after closing quotes, brackets and emphasis', () => {
    expect(endsWithQuestion('Shall I go on?')).toBe(true)
    expect(endsWithQuestion('Two options.\n\n**Which one do you want?**  ')).toBe(true)
    expect(endsWithQuestion('(Should I?)')).toBe(true)
    // a fence inside a list item, or indented, is still a fence: the question after it counts, an unclosed one's text does not
    expect(endsWithQuestion('1. ```bash\n   cmd\n   ```\n\nShall I continue?')).toBe(true)
    expect(endsWithQuestion('- ```js\n  code\n  ```\n\nShould I go on?')).toBe(true)
    expect(endsWithQuestion('Run:\n\n    ```\n    x?')).toBe(false)
    expect(endsWithQuestion('Want me to run it?')).toBe(true)
    expect(endsWithQuestion('Is it right? I checked it twice.')).toBe(false)
    expect(endsWithQuestion('Which one?\n\nI went with the first.')).toBe(false)
    expect(endsWithQuestion('')).toBe(false)
  })
  test('a ? in code or in a quote is not a question (real shapes, made-up words)', () => {
    expect(endsWithQuestion('Changed `name` to `String?`')).toBe(false)
    expect(endsWithQuestion('The tag pattern is now `^v\\d+(-rc)?`')).toBe(false)
    expect(endsWithQuestion('The query:\n\n```sql\nSELECT id FROM notes WHERE owner = ?\n```')).toBe(false)
    expect(endsWithQuestion('The probe now checks "is it ready?"')).toBe(false)
    expect(endsWithQuestion('An open fence at the end:\n```\nwhere = ?')).toBe(false)
    expect(endsWithQuestion('Should I rename `old` to `new`?')).toBe(true)
  })
  test.each(['```', '~~~'])('a reply ending in a %s fence does not ask a question', (fence) => {
    expect(endsWithQuestion(`Ok?\n\n${fence}text\nExample\n${fence}\n `)).toBe(false)
    expect(endsWithQuestion(`Ok?\n\n${fence}\nExample?`)).toBe(false)
    expect(endsWithQuestion(`${fence}\nExample\n${fence}\n\nShould I go on?`)).toBe(true)
    expect(endsWithQuestion(`${fence}${fence[0]}\n${fence}\nExample?`)).toBe(false)
  })
  test('a question in a reply that went on to a tool call is not one', () => {
    const rs = rows(fixture('trailing-question'))
    const ask = rs.findLast((r) => r.type === 'assistant') as Record<string, unknown>
    // the same text, then a tool call after it: the turn goes on
    ;(ask.message as Record<string, unknown>).stop_reason = 'tool_use'
    const tool = structuredClone(ask)
    tool.uuid = '00000000-0000-4000-8000-0000000000ff'
    ;(tool.message as Record<string, unknown>).content = [
      { type: 'tool_use', id: 'toolu_x', name: 'Read', input: { file_path: '/home/alex/project/a.md' } },
    ]
    expect(classifyStop(lines([...rs, tool]), quiet)).toMatchObject({ kind: 'none' })
  })
  test('a question as the last record of a turn that did not end (stop_reason tool_use) is not one', () => {
    const l = lastPatched('trailing-question', (r) => {
      ;(r.message as Record<string, unknown>).stop_reason = 'tool_use'
    })
    expect(classifyStop(l, quiet)).toEqual({ kind: 'none' })
  })
  test('red proof: the ? must end the reply, not just appear in its last paragraph', () => {
    const l = lastPatched('trailing-question', (r) => {
      textOf(r).text = 'The lists overlap.\n\nShould I merge them? I will wait for your answer.'
    })
    expect(classifyStop(l, quiet)).toMatchObject({ kind: 'none' })
  })
})

describe('the stuck rules', () => {
  /** The sample's prompt, then `n` calls each with its own id and result; `input`/`output` vary the i-th call or result. */
  const repeated = (
    n: number,
    vary: { input?: (i: number) => unknown; output?: (i: number) => unknown; pendingLast?: boolean } = {},
  ) => {
    const rs = rows(fixture('repeated-tool-call'))
    const isResult = (r: Record<string, unknown>) =>
      r.type === 'user' && Array.isArray((r.message as { content: unknown }).content)
    const head = rs.filter((r) => r.type !== 'assistant' && !isResult(r))
    const call = rs.find((r) => r.type === 'assistant') as Record<string, unknown>
    const result = rs.find(isResult) as Record<string, unknown>
    const out: Record<string, unknown>[] = []
    for (let i = 0; i < n; i++) {
      const c = structuredClone(call)
      c.uuid = `00000000-0000-4000-8000-1000000000${String(i).padStart(2, '0')}`
      const use = (c.message as { content: Record<string, unknown>[] }).content[0] as Record<string, unknown>
      use.id = `toolu_run_${i}`
      if (vary.input) use.input = vary.input(i)
      out.push(c)
      if (vary.pendingLast && i === n - 1) break
      const res = structuredClone(result)
      res.uuid = `00000000-0000-4000-8000-2000000000${String(i).padStart(2, '0')}`
      const block = (res.message as { content: Record<string, unknown>[] }).content[0] as Record<string, unknown>
      block.tool_use_id = use.id
      if (vary.output) block.content = vary.output(i)
      out.push(res)
    }
    return lines([...head, ...out])
  }
  test(`${REPEAT_N - 1} identical calls and results are honest work; ${REPEAT_N} are a loop`, () => {
    expect(classifyStop(repeated(REPEAT_N - 1), quiet)).toMatchObject({ kind: 'none' })
    expect(classifyStop(repeated(REPEAT_N), quiet)).toMatchObject({ kind: 'stuck', how: 'repeat', count: REPEAT_N })
  })
  test(`while busy it takes ${REPEAT_BUSY_N}`, () => {
    expect(classifyStop(repeated(REPEAT_BUSY_N - 1), { ...quiet, busy: true })).toMatchObject({ kind: 'none' })
    expect(classifyStop(repeated(REPEAT_BUSY_N), { ...quiet, busy: true })).toMatchObject({
      kind: 'stuck',
      how: 'repeat',
    })
  })
  test('a different input in the run breaks it', () => {
    const l = repeated(REPEAT_N, { input: (i) => ({ command: i === 2 ? 'ls' : 'cat notes.lock' }) })
    expect(classifyStop(l, quiet)).toMatchObject({ kind: 'none' })
  })
  test('red proof: a wait-poll whose output moves is never a run, however long', () => {
    const l = repeated(REPEAT_BUSY_N * 2, { output: (i) => `waiting: ${i} jobs ahead` })
    expect(classifyStop(l, quiet)).toMatchObject({ kind: 'none' })
  })
  test('a call still waiting on its result is not counted', () => {
    expect(classifyStop(repeated(REPEAT_N + 1, { pendingLast: true }), quiet)).toMatchObject({ count: REPEAT_N })
    expect(classifyStop(repeated(REPEAT_N, { pendingLast: true }), { quietMs: 1_000 })).toEqual({
      kind: 'none',
      recheckInMs: STUCK_MS - 1_000,
    })
  })
  test('the input hash ignores key order and sees every value', () => {
    expect(callHash('Bash', { a: 1, b: [1, { c: 2, d: 3 }] })).toBe(callHash('Bash', { b: [1, { d: 3, c: 2 }], a: 1 }))
    expect(callHash('Bash', { a: 1 })).not.toBe(callHash('Bash', { a: 2 }))
    expect(callHash('Bash', { a: 1 })).not.toBe(callHash('Read', { a: 1 }))
    expect(callHash('Bash', { a: 1 }, 'one')).not.toBe(callHash('Bash', { a: 1 }, 'two'))
  })
  test('a run in an earlier turn does not count (a new prompt starts a new run)', () => {
    const rs = rows(fixture('repeated-tool-call'))
    const prompt = rs.find((r) => r.type === 'user' && typeof (r.message as { content: unknown }).content === 'string')
    const again = { ...structuredClone(prompt), uuid: '00000000-0000-4000-8000-2000000000aa' } as Record<
      string,
      unknown
    >
    expect(classifyStop(lines([...rs, again]), quiet)).toMatchObject({ kind: 'none' })
  })
  test('a meta record inside the run (a skill body Claude Code adds) does not break it', () => {
    const rs = rows(fixture('repeated-tool-call'))
    const meta = {
      ...structuredClone(
        rs.find((r) => r.type === 'user' && typeof (r.message as { content: unknown }).content === 'string'),
      ),
      isMeta: true,
      uuid: '00000000-0000-4000-8000-3000000000aa',
      message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /home/alex/skills' }] },
    } as Record<string, unknown>
    rs.splice(rs.length - 2, 0, meta)
    expect(classifyStop(lines(rs), quiet)).toMatchObject({ kind: 'stuck', how: 'repeat' })
  })
  test('a subagent or an open question with no result is never stuck', () => {
    for (const name of ['Agent', 'Task']) {
      const l = lastPatched('tool-no-result', (r) => {
        ;((r.message as { content: Record<string, unknown>[] }).content[0] as Record<string, unknown>).name = name
      })
      expect(classifyStop(l, { quietMs: STUCK_MS * 3 })).toMatchObject({ kind: 'none' })
    }
  })
  test('a cut by max_tokens is stuck too; a reply that ended normally is not', () => {
    const cut = lastPatched('turn-cut', (r) => {
      ;(r.message as Record<string, unknown>).stop_reason = 'max_tokens'
    })
    expect(classifyStop(cut, { quietMs: CUT_QUIET_MS })).toMatchObject({ kind: 'stuck', how: 'cut' })
    const ended = lastPatched('turn-cut', (r) => {
      ;(r.message as Record<string, unknown>).stop_reason = 'end_turn'
    })
    expect(classifyStop(ended, quiet)).toMatchObject({ kind: 'none' })
  })
  test('the tool result back, the model still working: none until STUCK_MS, then no_reply_tool', () => {
    const rs = rows(fixture('trailing-question'))
    const l = lines(rs.slice(0, rs.findIndex((r) => r.type === 'assistant') + 2))
    expect(classifyStop(l, { quietMs: STUCK_MS - 1_000 })).toEqual({ kind: 'none', recheckInMs: 1_000 })
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'no_reply_tool' })
  })
  test('a sidechain record at the end is skipped', () => {
    const rs = rows(fixture('normal-end'))
    const side = {
      ...structuredClone(rows(fixture('turn-cut')).findLast((r) => r.type === 'assistant')),
      isSidechain: true,
    }
    expect(classifyStop(lines([...rs, side as Record<string, unknown>]), quiet)).toMatchObject({ kind: 'none' })
  })
})
