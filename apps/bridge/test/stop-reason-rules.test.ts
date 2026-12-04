// The stop rules added after the real-data check (router/stop-reason.ts): two kinds of "no reply", the cap on subagent calls, the
// repeat exemptions and the time limits inside a run, the longer window for a shell step, and the cut rule's own quiet wait.
// Every transcript is built here in Claude Code's record shapes with made-up content and times (seconds from a fixed start).
import { describe, expect, test } from 'bun:test'
import {
  CUT_QUIET_MS,
  classifyStop,
  LONG_TOOL_CAP_MS,
  REPEAT_GAP_MAX_MS,
  REPEAT_N,
  REPEAT_STEP_MAX_MS,
  STUCK_MS,
} from '../src/router/stop-reason.ts'

type R = Record<string, unknown>
const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const iso = (s: number) => new Date(T0 + s * 1000).toISOString()
let n = 0
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
const base = (s: number, extra: R = {}): R => ({ uuid: id(), timestamp: iso(s), isSidechain: false, ...extra })
const prompt = (s: number, text = 'Tidy the notes.', extra: R = {}): R =>
  base(s, { type: 'user', message: { role: 'user', content: text }, ...extra })
const use = (s: number, name: string, input: unknown, tid: string, extra: R = {}): R =>
  base(s, {
    type: 'assistant',
    message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input }] },
    ...extra,
  })
const result = (s: number, tid: string, content = 'ok'): R =>
  base(s, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content, is_error: false }] },
  })
const say = (s: number, text: string, stop: string | null, extra: R = {}): R =>
  base(s, {
    type: 'assistant',
    message: { role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] },
    ...extra,
  })
const L = (rs: R[]) => rs.map((r) => JSON.stringify(r))

/** `count` identical finished calls: each step takes `step` s and the next call starts `gap` s after the last result. */
function run(name: string, count: number, step = 1, gap = 2, input: unknown = { k: 1 }): R[] {
  const out: R[] = [prompt(0)]
  let t = 1
  for (let i = 0; i < count; i++) {
    out.push(use(t, name, input, `t${i}`))
    out.push(result(t + step, `t${i}`))
    t += step + gap
  }
  return out
}

describe('no reply after a tool result, or after a typed prompt', () => {
  const afterResult = () => L([prompt(0), use(1, 'Read', { f: 1 }, 'a'), result(2, 'a')])
  test('a tool result nobody answered: stuck once quiet STUCK_MS, at once when the session exited', () => {
    expect(classifyStop(afterResult(), { quietMs: STUCK_MS - 1 })).toEqual({ kind: 'none', recheckInMs: 1 })
    expect(classifyStop(afterResult(), { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'no_reply_tool' })
    expect(classifyStop(afterResult(), { quietMs: 0, exited: true })).toMatchObject({
      kind: 'stuck',
      how: 'no_reply_tool',
    })
  })
  test('a typed prompt nobody answered: stuck once quiet STUCK_MS, at once when the session exited', () => {
    const l = L([say(0, 'Done.', 'end_turn'), prompt(5, 'And the other file?')])
    expect(classifyStop(l, { quietMs: STUCK_MS - 1 })).toEqual({ kind: 'none', recheckInMs: 1 })
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'no_reply_prompt' })
    expect(classifyStop(l, { quietMs: 0, exited: true })).toMatchObject({ kind: 'stuck', how: 'no_reply_prompt' })
  })
  test('the stop is keyed by the unanswered record and carries the time of the answer before it', () => {
    const rs = [say(0, 'Done.', 'end_turn'), prompt(5, 'And the other file?')]
    const r = classifyStop(L(rs), { quietMs: STUCK_MS })
    expect(r).toMatchObject({ uuid: rs[1]?.uuid, prevAt: T0 })
  })
  test.each([
    ['an interrupt note', '[Request interrupted by user]'],
    ['a slash command echo', '<command-name>/clear</command-name>'],
    ['a local command output', '<local-command-stdout>Cleared</local-command-stdout>'],
  ])('%s as the last record needs no reply', (_n, text) => {
    expect(classifyStop(L([say(0, 'Done.', 'end_turn'), prompt(5, text)]), { quietMs: STUCK_MS * 4 })).toEqual({
      kind: 'none',
    })
  })
  test('the owner interrupting a step ends the turn: its tool result is not an unanswered one', () => {
    for (const content of [
      '[Request interrupted by user for tool use]',
      [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
    ]) {
      const l = L([prompt(0), use(1, 'Bash', { c: 1 }, 'a'), result(2, 'a', content as never)])
      expect(classifyStop(l, { quietMs: STUCK_MS * 4 })).toEqual({ kind: 'none' })
    }
  })
  test('a meta record (text Claude Code adds) is not a prompt, and does not hide the tool result before it', () => {
    const meta = prompt(3, 'Base directory for this skill', { isMeta: true })
    expect(classifyStop(L([say(0, 'Done.', 'end_turn'), meta]), { quietMs: STUCK_MS * 4 })).toEqual({ kind: 'none' })
    const l = L([prompt(0), use(1, 'Skill', { s: 1 }, 'a'), result(2, 'a'), meta])
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'no_reply_tool' })
  })
  test('a result with another call of the same turn still pending is waiting on that call, not unanswered', () => {
    const rs = [prompt(0), use(1, 'Bash', { c: 1 }, 'a'), use(1, 'Bash', { c: 2 }, 'b'), result(5, 'a')]
    expect(classifyStop(L(rs), { quietMs: STUCK_MS - 1 })).toMatchObject({ kind: 'none' })
    expect(classifyStop(L(rs), { quietMs: STUCK_MS })).toMatchObject({
      kind: 'stuck',
      how: 'tool',
      uuid: rs[2]?.uuid,
    })
  })
})

describe('a subagent call is exempt only up to a cap', () => {
  const agent = (name: string) => L([prompt(0), use(1, name, { prompt: 'x' }, 'a')])
  test.each(['Agent', 'Task'])(
    '%s: waiting until LONG_TOOL_CAP_MS, then stuck; stuck at once when the session exited',
    (name) => {
      expect(classifyStop(agent(name), { quietMs: LONG_TOOL_CAP_MS - 60_000 })).toEqual({
        kind: 'none',
        recheckInMs: 60_000,
      })
      expect(classifyStop(agent(name), { quietMs: LONG_TOOL_CAP_MS })).toMatchObject({ kind: 'stuck', how: 'tool' })
      expect(classifyStop(agent(name), { quietMs: 0, exited: true })).toMatchObject({ kind: 'stuck', how: 'tool' })
    },
  )
  test('an open AskUserQuestion stays a question however long it waits', () => {
    expect(classifyStop(agent('AskUserQuestion'), { quietMs: LONG_TOOL_CAP_MS * 5 })).toMatchObject({
      kind: 'question',
      how: 'ask',
    })
  })
})

describe('a repeat is not a poll loop or a screen tool', () => {
  test.each([
    'mcp__talos-app__screen_key',
    'mcp__talos-app__screen_click',
    'mcp__talos-app__screen_shot',
    'mcp__talos-app__screen_open_app',
    'mcp__talos-browser__browser_take_screenshot',
    'mcp__Claude_Browser__browser_take_screenshot',
  ])('%s repeated is never a loop', (name) => {
    expect(classifyStop(L(run(name, REPEAT_N * 2)), { quietMs: 5_000 })).toMatchObject({ kind: 'none' })
  })
  test('the same count of another tool is one (the control)', () => {
    expect(classifyStop(L(run('mcp__talos-app__read_thread', REPEAT_N)), { quietMs: 5_000 })).toMatchObject({
      kind: 'stuck',
      how: 'repeat',
    })
  })
  test('a step that took REPEAT_STEP_MAX_MS breaks the run; one just under does not', () => {
    const s = REPEAT_STEP_MAX_MS / 1000
    expect(classifyStop(L(run('Bash', REPEAT_N, s - 1)), { quietMs: 5_000 })).toMatchObject({ how: 'repeat' })
    expect(classifyStop(L(run('Bash', REPEAT_N, s)), { quietMs: 5_000 })).toMatchObject({ kind: 'none' })
  })
  test('a call that starts more than REPEAT_GAP_MAX_MS after the last result breaks the run; exactly that does not', () => {
    const g = REPEAT_GAP_MAX_MS / 1000
    expect(classifyStop(L(run('Bash', REPEAT_N, 1, g)), { quietMs: 5_000 })).toMatchObject({ how: 'repeat' })
    expect(classifyStop(L(run('Bash', REPEAT_N, 1, g + 1)), { quietMs: 5_000 })).toMatchObject({ kind: 'none' })
  })
  test('red proof: a poll loop that sleeps in the middle (one slow gap) is shorter than REPEAT_N', () => {
    const rs = run('Bash', REPEAT_N, 1, 2)
    // move the first six records (three calls) a minute earlier: the gap after them is over the limit
    for (const r of rs.slice(0, 7)) r.timestamp = new Date(Date.parse(r.timestamp as string) - 60_000).toISOString()
    expect(classifyStop(L(rs), { quietMs: 5_000 })).toMatchObject({ kind: 'none' })
  })
})

describe('a long shell step', () => {
  const bash = (input: unknown) => L([prompt(0), use(1, 'Bash', input, 'a')])
  test('Bash is stuck after STUCK_MS like any tool, or when the session exited (no longer window: the long Mac steps were a laptop asleep)', () => {
    expect(classifyStop(bash({ command: 'make' }), { quietMs: STUCK_MS - 1_000 })).toEqual({
      kind: 'none',
      recheckInMs: 1_000,
    })
    expect(classifyStop(bash({ command: 'make' }), { quietMs: STUCK_MS })).toMatchObject({
      kind: 'stuck',
      how: 'tool',
      windowMs: STUCK_MS,
    })
    expect(classifyStop(bash({ command: 'make' }), { quietMs: 0, exited: true })).toMatchObject({ how: 'tool' })
  })
  test('another tool keeps STUCK_MS', () => {
    const l = L([prompt(0), use(1, 'Read', { f: 1 }, 'a')])
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'tool' })
  })
  test('a background Bash returns at once: a missing result is a real stall, on the normal window', () => {
    expect(classifyStop(bash({ command: 'make', run_in_background: true }), { quietMs: STUCK_MS })).toMatchObject({
      kind: 'stuck',
      how: 'tool',
    })
  })
  test('a background Bash that started fine and a turn that then ended is a normal end', () => {
    const l = L([
      prompt(0),
      use(1, 'Bash', { command: 'make', run_in_background: true }, 'a'),
      result(2, 'a', 'Command running in background'),
      say(3, 'Started the build.', 'end_turn'),
    ])
    expect(classifyStop(l, { quietMs: STUCK_MS * 5 })).toEqual({ kind: 'none' })
  })
})

describe('the cut rule', () => {
  const cut = (extra: R = {}) => L([prompt(0), say(1, 'First the headings, then', null, extra)])
  test('stuck only after CUT_QUIET_MS, or when the session exited: a reply still streaming is not cut', () => {
    expect(classifyStop(cut(), { quietMs: 5_000 })).toEqual({ kind: 'none', recheckInMs: CUT_QUIET_MS - 5_000 })
    expect(classifyStop(cut(), { quietMs: CUT_QUIET_MS })).toMatchObject({ kind: 'stuck', how: 'cut' })
    expect(classifyStop(cut(), { quietMs: 0, exited: true })).toMatchObject({ kind: 'stuck', how: 'cut' })
  })
  test('max_tokens waits the same way', () => {
    const l = L([prompt(0), say(1, 'x', 'max_tokens')])
    expect(classifyStop(l, { quietMs: 5_000 })).toMatchObject({ kind: 'none' })
    expect(classifyStop(l, { quietMs: CUT_QUIET_MS })).toMatchObject({ how: 'cut' })
  })
  test('a subagent or sidechain record is never a cut', () => {
    const ended = [prompt(0), say(1, 'Done.', 'end_turn')]
    const side = say(2, 'First the headings, then', null, { isSidechain: true })
    expect(classifyStop(L([...ended, side]), { quietMs: STUCK_MS, exited: true })).toEqual({ kind: 'none' })
    expect(classifyStop(cut({ agentId: 'a1b2c3' }), { quietMs: STUCK_MS, exited: true })).toEqual({ kind: 'none' })
  })
})

describe('review fixes: the window that fired, background agents, a hung stream, and records that are not messages', () => {
  const stuckAt = (name: string, input: unknown = {}) =>
    classifyStop(L([prompt(0), use(1, name, input, 'a')]), { quietMs: LONG_TOOL_CAP_MS })
  test('a stuck step carries the window that fired', () => {
    expect(stuckAt('Bash', { command: 'make' })).toMatchObject({ how: 'tool', windowMs: STUCK_MS })
    expect(stuckAt('Agent', { prompt: 'x' })).toMatchObject({ how: 'tool', windowMs: LONG_TOOL_CAP_MS })
    expect(stuckAt('Read', { f: 1 })).toMatchObject({ how: 'tool', windowMs: STUCK_MS })
  })
  test('a background Agent returns at once: it gets the normal window, not the 2 h cap', () => {
    const l = L([prompt(0), use(1, 'Agent', { prompt: 'x', run_in_background: true }, 'a')])
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'tool', windowMs: STUCK_MS })
  })
  test('a reply that hangs while the pane still draws (busy) is told after STUCK_MS, not never', () => {
    const l = L([prompt(0), say(1, 'First the headings, then', null)])
    expect(classifyStop(l, { quietMs: CUT_QUIET_MS, busy: true })).toEqual({
      kind: 'none',
      recheckInMs: STUCK_MS - CUT_QUIET_MS,
    })
    expect(classifyStop(l, { quietMs: STUCK_MS, busy: true })).toMatchObject({ kind: 'stuck', how: 'no_reply_stream' })
    expect(classifyStop(l, { quietMs: CUT_QUIET_MS })).toMatchObject({ kind: 'stuck', how: 'cut' })
  })
  test.each(['isCompactSummary', 'isVisibleInTranscriptOnly'])(
    'the record Claude Code writes after compacting (%s) is not a prompt',
    (flag) => {
      const l = L([
        say(0, 'Done.', 'end_turn'),
        prompt(5, 'This session is being continued from a summary', { [flag]: true }),
      ])
      expect(classifyStop(l, { quietMs: STUCK_MS * 4 })).toEqual({ kind: 'none' })
      const afterTool = L([
        prompt(0),
        use(1, 'Read', { f: 1 }, 'a'),
        result(2, 'a'),
        prompt(3, 'summary', { [flag]: true }),
      ])
      expect(classifyStop(afterTool, { quietMs: STUCK_MS })).toMatchObject({ how: 'no_reply_tool' })
    },
  )
  test('a notice with leading whitespace or a newline is still a notice, not an unanswered prompt', () => {
    for (const lead of ['\n', '  ', '\n\n ']) {
      const l = L([
        say(0, 'Started it.', 'end_turn'),
        prompt(5, `${lead}<task-notification><task-id>b1</task-id></task-notification>`),
      ])
      expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ how: 'no_reply_notice' })
    }
  })
  test('a "background task finished" notice is not the owner’s message: its own kind', () => {
    const l = L([
      say(0, 'Started it.', 'end_turn'),
      prompt(5, '<task-notification><task-id>b1</task-id></task-notification>'),
    ])
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ kind: 'stuck', how: 'no_reply_notice' })
    expect(classifyStop(l, { quietMs: 0, exited: true })).toMatchObject({ how: 'no_reply_notice' })
    expect(classifyStop(l, { quietMs: STUCK_MS - 1 })).toMatchObject({ kind: 'none' })
  })
})

describe('a structured-output call ends its turn', () => {
  test('a StructuredOutput result as the last record is a finished turn, never no_reply_tool; a pending one is never stuck:tool', () => {
    const done = L([prompt(0), use(1, 'StructuredOutput', { answer: 1 }, 'a'), result(2, 'a')])
    expect(classifyStop(done, { quietMs: STUCK_MS * 4 })).toEqual({ kind: 'none' })
    expect(classifyStop(done, { quietMs: 0, exited: true })).toEqual({ kind: 'none' })
    const pending = L([prompt(0), use(1, 'StructuredOutput', { answer: 1 }, 'a')])
    expect(classifyStop(pending, { quietMs: STUCK_MS * 4 })).toEqual({ kind: 'none' })
    expect(classifyStop(pending, { quietMs: 0, exited: true })).toEqual({ kind: 'none' })
  })
  test('the control: another tool result as the last record is still no_reply_tool', () => {
    const l = L([prompt(0), use(1, 'Read', { f: 1 }, 'a'), result(2, 'a')])
    expect(classifyStop(l, { quietMs: STUCK_MS })).toMatchObject({ how: 'no_reply_tool' })
  })
})
