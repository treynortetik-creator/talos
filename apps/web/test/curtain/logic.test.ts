// "Behind the curtain" rows and the sheet's state (features/curtain/logic.ts): what each kept item reads as, that a result is capped and no
// item shows as raw JSON, how pages merge by seq, and that one bad item or a failed poll never empties what is shown.
import { describe, expect, it } from 'vitest'
import {
  cap,
  curtainReducer,
  hasHole,
  initialCurtain,
  liveActivity,
  mergeItems,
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
    expect(rows[2]).toMatchObject({ label: 'Tool: Bash', text: 'ls /home/alex', chip: { text: 'You allowed it' } })
    expect(rows[3]?.chip?.text).toBe('You allowed it')
    expect(rows[4]).toMatchObject({ label: 'Result: Bash', cut: true })
    expect([...(rows[4]?.text ?? '')].length).toBe(RESULT_SHOW_CHARS + 1) // the cap and its ellipsis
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
    expect(rows[0]).toMatchObject({ label: 'Asked to use Bash', text: 'run ls?', chip: { text: 'You said no' } })
    expect(rows[1]?.chip).toEqual({ text: 'Waiting for you', tone: 'wait' })
  })

  it('a summarised-conversation boundary says who asked and the token sizes when they are known', () => {
    const rows = toRows(
      [
        it_(1, { type: 'compact_boundary', status: 'completed', trigger: 'auto', preTokens: 900, postTokens: 100 }),
        it_(2, { type: 'compact_boundary', status: 'completed', trigger: 'manual' }),
      ],
      [],
    )
    expect(rows[0]).toMatchObject({ kind: 'compact', text: 'From 900 to 100 tokens.' })
    expect(rows[1]).toMatchObject({ kind: 'compact', label: 'You asked to summarise the earlier conversation' })
    expect(rows[1]?.text).toBeUndefined()
  })

  it('a call still waiting for the owner says so', () => {
    const rows = toRows(
      [it_(1, { type: 'tool', status: 'running', toolUseId: 'a', toolName: 'Write', input: {}, approval: 'pending' })],
      [],
    )
    expect(rows[0]?.chip).toEqual({ text: 'Waiting for you', tone: 'wait' })
  })

  it('a failed result and a declined call read as failures', () => {
    const rows = toRows(
      [
        it_(1, { type: 'tool', status: 'running', toolUseId: 'a', toolName: 'Edit', input: {}, approval: 'decline' }),
        it_(2, {
          type: 'tool',
          status: 'failed',
          toolUseId: 'a',
          toolName: null,
          input: null,
          output: 'no',
          isError: true,
        }),
      ],
      [],
    )
    expect(rows[0]?.chip?.text).toBe('You said no')
    expect(rows[1]?.chip).toEqual({ text: 'Failed', tone: 'bad' })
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

  it('a tool call with no name and a message with no text degrade to a row, never a throw', () => {
    expect(() =>
      toRows(
        [it_(1, { type: 'tool' }), it_(2, { type: 'assistant_message' }), it_(3, { type: 'user_message', text: 5 })],
        [],
      ),
    ).not.toThrow()
  })

  it('the streaming text is a live row after the kept ones, marked Writing', () => {
    const rows = toRows(
      [it_(1, { type: 'user_message', text: 'q' })],
      [it_(2, { type: 'assistant_message', status: 'running', streaming: true, text: 'so far' })],
    )
    expect(rows.map((r) => r.kind)).toEqual(['you', 'agent'])
    expect(rows[1]).toMatchObject({ live: true, text: 'so far', chip: { text: 'Writing' } })
  })

  it('markup in an agent message stays text', () => {
    const rows = toRows(
      [it_(1, { type: 'assistant_message', status: 'completed', text: '<img src=x onerror=alert(1)>' })],
      [],
    )
    expect(rows[0]?.text).toBe('<img src=x onerror=alert(1)>')
  })

  it('cap counts characters, not bytes, and leaves a short text alone', () => {
    expect(cap('abc', 5)).toEqual({ text: 'abc', cut: false })
    expect(cap('ééé', 2)).toEqual({ text: 'éé…', cut: true })
  })
})

describe('the sheet state', () => {
  const a = it_(1, { type: 'user_message', text: 'a' })
  const b = it_(2, { type: 'user_message', text: 'b' })
  const c = it_(3, { type: 'user_message', text: 'c' })

  it('merges by seq: no repeat, oldest first, whatever order pages arrive in', () => {
    expect(mergeItems([b, c], [a, b]).map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('the first page, then a newer page, then an older page', () => {
    let s = curtainReducer(initialCurtain(), { type: 'first', items: [b], hasOlder: true, live: [] })
    s = curtainReducer(s, { type: 'newer', items: [c], live: [] })
    s = curtainReducer(s, { type: 'older', items: [a], hasOlder: false })
    expect(s.items.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(s).toMatchObject({ hasOlder: false, phase: 'ready', loadingOlder: false })
  })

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

  it('the first load failing fails the sheet; a later failure keeps the list and says so', () => {
    const failed = curtainReducer(initialCurtain(), { type: 'failed', error: 'offline' })
    expect(failed).toMatchObject({ phase: 'failed', error: 'offline' })
    let s = curtainReducer(initialCurtain(), { type: 'first', items: [a], hasOlder: false, live: [] })
    s = curtainReducer(s, { type: 'failed', error: 'offline' })
    expect(s).toMatchObject({ phase: 'ready', error: 'offline' })
    expect(s.items).toHaveLength(1)
    s = curtainReducer(s, { type: 'newer', items: [b], live: [] })
    expect(s.error).toBeNull() // the next good poll clears it
  })

  it('an empty first page is ready with no items (the sheet says nothing has happened), not loading', () => {
    const s = curtainReducer(initialCurtain(), { type: 'first', items: [], hasOlder: false, live: [] })
    expect(s.phase).toBe('ready')
  })

  it('an older load that fails stops the spinner and keeps the list', () => {
    let s = curtainReducer(initialCurtain(), { type: 'first', items: [b], hasOlder: true, live: [] })
    s = curtainReducer(s, { type: 'olderStart' })
    s = curtainReducer(s, { type: 'failed', error: 'x', older: true })
    expect(s).toMatchObject({ loadingOlder: false, hasOlder: true })
  })
})

describe('a hole in a forward page', () => {
  const at = (...seqs: number[]) => seqs.map((seq) => it_(seq, { type: 'error', text: 'x' }))
  it('is a gap inside the page, or a first item past the last one the sheet has', () => {
    expect(hasHole(5, at(6, 7, 8))).toBe(false)
    expect(hasHole(5, at(6, 8))).toBe(true)
    expect(hasHole(5, at(7, 8))).toBe(true)
  })
  it('an empty page and a read from the start have none to check', () => {
    expect(hasHole(5, [])).toBe(false)
    expect(hasHole(0, at(3, 4))).toBe(false)
  })
})

describe('liveActivity: what the working line says now', () => {
  it('names the tool call still running, in plain words', () => {
    const items = [
      it_(1, { type: 'user_message', text: 'go' }),
      it_(2, { type: 'tool', toolUseId: 'a', toolName: 'Bash', input: { command: 'npm test' } }),
    ]
    expect(liveActivity(items, [])).toEqual({ text: 'Running npm test', waiting: false })
  })
  it('says Reading / Editing for file tools and falls back to the tool name', () => {
    const t = (name: string, input: unknown) => [it_(1, { type: 'tool', toolUseId: 'a', toolName: name, input })]
    expect(liveActivity(t('Read', { file_path: '/src/x.ts' }), [])?.text).toBe('Reading /src/x.ts')
    expect(liveActivity(t('Edit', { file_path: '/src/Timeline.tsx' }), [])?.text).toBe('Editing Timeline.tsx')
    expect(liveActivity(t('Frobnicate', {}), [])?.text).toBe('Using Frobnicate')
  })
  it('moves on once the call has a result, and says Writing the reply while text streams', () => {
    const done = [
      it_(1, { type: 'tool', toolUseId: 'a', toolName: 'Bash', input: { command: 'ls' } }),
      it_(2, { type: 'tool', toolUseId: 'a', toolName: null, output: 'x' }),
    ]
    expect(liveActivity(done, [])).toBeUndefined()
    const live = [it_(3, { type: 'assistant_message', streaming: true, text: 'Hel' })]
    expect(liveActivity(done, live)?.text).toBe('Writing the reply')
  })
  it('flags waiting while an approval is pending, and caps a long line to one line', () => {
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
    expect([...(a?.text ?? '')].length).toBeLessThanOrEqual(80)
    expect(a?.text.endsWith('…')).toBe(true)
  })
  it('has nothing for an unreadable trace', () => {
    expect(liveActivity([], [])).toBeUndefined()
    expect(liveActivity([it_(1, { type: 'tool', toolUseId: 'a' })], [])).toBeUndefined()
  })
})
