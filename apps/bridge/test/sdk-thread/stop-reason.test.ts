// An SDK thread's stop line comes from the turn's result message (subtype, terminal_reason, errors, api_error_status), never from
// the transcript. Pure part: sdk-thread/stop-reason.ts on hand-made results, the recorded fixtures, and the pane line's wording rules.
import { describe, expect, it } from 'bun:test'
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { SDK_STOP_LINE, sdkStopLine, terminalStatusFromResult } from '../../src/sdk-thread/stop-reason.ts'

const AGENT = 'Trip'
const ok = (over: Record<string, unknown> = {}) =>
  ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    terminal_reason: 'completed',
    ...over,
  }) as unknown as SDKResultMessage
const bad = (subtype: string, over: Record<string, unknown> = {}) =>
  ({ type: 'result', subtype, is_error: true, errors: [], ...over }) as unknown as SDKResultMessage

describe('one line per kind of result', () => {
  it('interrupted and cancelled turns say nothing: the owner asked for them', () => {
    expect(sdkStopLine(ok({ terminal_reason: 'aborted_streaming' }), AGENT)).toBeNull()
    expect(sdkStopLine(ok({ terminal_reason: 'aborted_tools' }), AGENT)).toBeNull()
    expect(
      sdkStopLine(bad('error_during_execution', { errors: ['Request was Interrupted by user'] }), AGENT),
    ).toBeNull()
    expect(sdkStopLine(bad('error_during_execution', { errors: ['cancelled'] }), AGENT)).toBeNull()
    expect(terminalStatusFromResult(bad('error_during_execution', { errors: ['cancelled'] }))).toBe('cancelled')
  })

  it('a success envelope that carries an API failure is a failure: 529 overloaded, 429 rate, is_error alone', () => {
    expect(sdkStopLine(ok({ is_error: true, api_error_status: 529 }), AGENT)).toBe(SDK_STOP_LINE.overloaded(AGENT))
    expect(sdkStopLine(ok({ api_error_status: 429 }), AGENT)).toBe(SDK_STOP_LINE.rate(AGENT))
    expect(sdkStopLine(ok({ is_error: true }), AGENT)).toBe(SDK_STOP_LINE.other(AGENT))
  })
})

describe('the pane stop line wording rules', () => {
  it('nothing from a result or its errors is put in a line, and the thread is named first', () => {
    const secret = 'sk-secret /nohome/alex/private.txt'
    const lines = [
      sdkStopLine(bad('error_during_execution', { errors: [secret], result: secret }), AGENT),
      sdkStopLine(ok({ is_error: true, result: secret, errors: [secret] }), AGENT),
      sdkStopLine(bad('error_max_turns', { errors: [secret] }), AGENT),
    ]
    for (const l of lines) {
      expect(l).not.toBeNull()
      expect(l).not.toContain('sk-secret')
      expect(l).not.toContain('/home/')
      expect(l?.startsWith(AGENT)).toBe(true)
    }
  })
})
