// The stop rules added after the real-data check (router/stop-reason.ts): two kinds of "no reply", the cap on subagent calls, the
// repeat exemptions and the time limits inside a run, the longer window for a shell step, and the cut rule's own quiet wait.
// Every transcript is built here in Claude Code's record shapes with made-up content and times (seconds from a fixed start).
import { describe, expect, test } from 'bun:test'
import { CUT_QUIET_MS, classifyStop, LONG_TOOL_CAP_MS, REPEAT_N, STUCK_MS } from '../src/router/stop-reason.ts'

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
  test('the owner interrupting a step ends the turn: its tool result is not an unanswered one', () => {
    for (const content of [
      '[Request interrupted by user for tool use]',
      [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
    ]) {
      const l = L([prompt(0), use(1, 'Bash', { c: 1 }, 'a'), result(2, 'a', content as never)])
      expect(classifyStop(l, { quietMs: STUCK_MS * 4 })).toEqual({ kind: 'none' })
    }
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
})

describe('review fixes: the window that fired, background agents, a hung stream, and records that are not messages', () => {
  test('a reply that hangs while the pane still draws (busy) is told after STUCK_MS, not never', () => {
    const l = L([prompt(0), say(1, 'First the headings, then', null)])
    expect(classifyStop(l, { quietMs: CUT_QUIET_MS, busy: true })).toEqual({
      kind: 'none',
      recheckInMs: STUCK_MS - CUT_QUIET_MS,
    })
    expect(classifyStop(l, { quietMs: STUCK_MS, busy: true })).toMatchObject({ kind: 'stuck', how: 'no_reply_stream' })
    expect(classifyStop(l, { quietMs: CUT_QUIET_MS })).toMatchObject({ kind: 'stuck', how: 'cut' })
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
