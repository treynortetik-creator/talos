// "Behind the curtain" rows and the sheet's state (features/curtain/logic.ts): what each kept item reads as, that a result is capped and no
// item shows as raw JSON, how pages merge by seq, and that one bad item or a failed poll never empties what is shown.
import { describe, expect, it } from 'vitest'
import {
  curtainReducer,
  initialCurtain,
  liveActivity,
  RESULT_SHOW_CHARS,
  toolSummary,
  toRows,
} from '../../src/features/curtain/logic.ts'
import type { TraceRaw } from '../../src/lib/traceClient.ts'

const at = '2026-10-28T15:00:00.000Z'
const it_ = (seq: number, o: Record<string, unknown>): TraceRaw => ({ seq, at, kind: String(o.type), ...o })

describe('rows by type', () => {
  it('lists a message, a tool call with its ask, its capped result, an error, a boundary and an interrupted message', () => {
    const items = [
      it_(1, { type: 'user_message', status: 'completed', text: 'hello' }),
      it_(2, { type: 'assistant_message', status: 'completed', text: 'hi' }),
      it_(3, {
        type: 'tool',
        status: 'running',
        toolUseId: 'a',
        toolName: 'Bash',
        input: { command: 'ls /home/alex' },
        approval: 'pending',
      }),
      it_(4, { type: 'approval_request', status: 'completed', toolUseId: 'a', tool: 'Bash', decision: 'accept' }),
      it_(5, {
        type: 'tool',
        status: 'completed',
        toolUseId: 'a',
        toolName: null,
        input: null,
        output: 'x'.repeat(RESULT_SHOW_CHARS + 50),
      }),
      it_(6, { type: 'error', status: 'failed', text: 'boom' }),
      it_(7, { type: 'compact_boundary', status: 'completed' }),
      it_(8, { type: 'assistant_message', status: 'interrupted', text: 'half a sen' }),
    ]
    const rows = toRows(items, [])
    expect(rows.map((r) => r.kind)).toEqual([
      'you',
      'agent',
      'tool',
      'ask',
      'result',
      'error',
      'compact',
      'interrupted',
    ])
    // the call shows where its ask ended (the later line wins over the call's own "pending")
    expect(rows[2]).toMatchObject({
      label: 'Using your Mac',
      details: 'Bash\nls /home/alex',
      chip: { text: 'You allowed it' },
    })
    expect(rows[3]?.chip?.text).toBe('You allowed it')
    expect(rows[4]).toMatchObject({ label: 'Using your Mac', cut: true })
    expect([...(rows[4]?.details ?? '').slice('Bash\n'.length)].length).toBe(RESULT_SHOW_CHARS + 1) // the cap and its ellipsis
    expect(rows[7]).toMatchObject({ chip: { text: 'Interrupted' }, text: 'half a sen' })
  })

  it('an ask keyed by requestId is one row at its first line, with the latest state; two asks stay two rows', () => {
    const rows = toRows(
      [
        it_(1, {
          type: 'approval_request',
          status: 'waiting',
          requestId: 'r1',
          toolUseId: 'a',
          tool: 'Bash',
          prompt: 'run ls?',
        }),
        it_(2, { type: 'approval_request', status: 'waiting', requestId: 'r2', tool: 'Write' }),
        it_(3, { type: 'approval_request', status: 'completed', requestId: 'r1', decision: 'decline' }),
      ],
      [],
    )
    expect(rows.map((r) => [r.seq, r.kind])).toEqual([
      [1, 'ask'],
      [2, 'ask'],
    ])
    expect(rows[0]).toMatchObject({
      label: 'Asked first: Using your Mac',
      details: 'Bash\nrun ls?',
      chip: { text: 'You said no' },
    })
    expect(rows[1]?.chip).toEqual({ text: 'Waiting for you', tone: 'wait' })
  })

  it('never shows an input as JSON: only a known one-line field, and nothing when there is none', () => {
    expect(toolSummary({ file_path: '/home/alex/a.txt', content: 'secret body' })).toBe('/home/alex/a.txt')
    expect(toolSummary({ weird: { deep: 1 } })).toBeUndefined()
    expect(toolSummary('{"command":"ls"}')).toBeUndefined() // a cut input arrives as JSON text: not shown
    const rows = toRows(
      [it_(1, { type: 'tool', status: 'running', toolUseId: 'a', toolName: 'X', input: { weird: { deep: 1 } } })],
      [],
    )
    expect(JSON.stringify(rows)).not.toContain('deep')
  })

  it('a type this build does not know is one plain row with none of its fields', () => {
    const rows = toRows([it_(1, { type: 'from_the_future', secret: 'do not show', text: 'nor this' })], [])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'other', label: 'Another step' })
    expect(JSON.stringify(rows)).not.toContain('do not show')
  })
})

describe('the sheet state', () => {
  const a = it_(1, { type: 'user_message', text: 'a' })
  const b = it_(2, { type: 'user_message', text: 'b' })

  it('a poll that finds nothing new clears the streaming text once its message is kept', () => {
    let s = curtainReducer(initialCurtain(), {
      type: 'first',
      items: [a],
      hasOlder: false,
      live: [it_(2, { type: 'assistant_message', streaming: true, text: 'x' })],
    })
    expect(s.live).toHaveLength(1)
    s = curtainReducer(s, { type: 'newer', items: [b], live: [] })
    expect(s.live).toEqual([])
  })
})

describe('liveActivity: what the working line says now', () => {
  it('names the tool call still running, in plain words', () => {
    const items = [
      it_(1, { type: 'user_message', text: 'go' }),
      it_(2, { type: 'tool', toolUseId: 'a', toolName: 'Bash', input: { command: 'npm test' } }),
    ]
    expect(liveActivity(items, [])).toEqual({ text: 'Running the tests', waiting: false })
  })
  it('says the conversation is being compacted until something newer comes', () => {
    const items = [
      it_(1, { type: 'user_message', text: 'go' }),
      it_(2, { type: 'compact_boundary', status: 'running' }),
    ]
    expect(liveActivity(items, [])).toEqual({ text: 'Compacting the conversation', waiting: false })
    expect(liveActivity([...items, it_(3, { type: 'turn_result' })], [])).toBeUndefined()
  })
  it('flags waiting while an approval is pending, and never shows the command', () => {
    const items = [
      it_(1, {
        type: 'tool',
        toolUseId: 'a',
        toolName: 'Bash',
        input: { command: `echo ${'y'.repeat(300)}` },
        approval: 'pending',
      }),
    ]
    const a = liveActivity(items, [])
    expect(a?.waiting).toBe(true)
    expect(a?.text).toBe('Using your Mac')
  })
})
