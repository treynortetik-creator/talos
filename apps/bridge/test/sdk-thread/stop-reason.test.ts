// An SDK thread's stop line comes from the turn's result message (subtype, terminal_reason, errors, api_error_status), never from
// the transcript. Pure part: sdk-thread/stop-reason.ts on hand-made results, the recorded fixtures, and the pane line's wording rules.
import { describe, expect, it } from 'bun:test'
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  requestSilenceLine,
  resultUserFacingError,
  SDK_STOP_LINE,
  sdkStopLine,
  terminalResultError,
  terminalStatusFromResult,
} from '../../src/sdk-thread/stop-reason.ts'
import { replayFixture } from './fixture-replay.ts'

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
  it('a success says nothing', () => {
    expect(sdkStopLine(ok(), AGENT)).toBeNull()
    expect(sdkStopLine(ok({ terminal_reason: undefined }), AGENT)).toBeNull()
  })

  it('error_max_turns: the step limit, with "go on"', () => {
    expect(sdkStopLine(bad('error_max_turns', { terminal_reason: 'max_turns' }), AGENT)).toBe(
      SDK_STOP_LINE.maxTurns(AGENT),
    )
    expect(SDK_STOP_LINE.maxTurns(AGENT)).toContain('go on')
  })

  it('error_during_execution: its last request failed, open the terminal', () => {
    expect(sdkStopLine(bad('error_during_execution', { errors: ['boom'] }), AGENT)).toBe(SDK_STOP_LINE.other(AGENT))
  })

  it('error_max_budget_usd: the spending limit', () => {
    expect(sdkStopLine(bad('error_max_budget_usd'), AGENT)).toBe(SDK_STOP_LINE.maxBudget(AGENT))
  })

  it('error_max_structured_output_retries: no structured output', () => {
    expect(sdkStopLine(bad('error_max_structured_output_retries'), AGENT)).toBe(SDK_STOP_LINE.structured(AGENT))
  })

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

  it.each([
    ['api_error', 'Claude gave up after repeated API errors.'],
    ['malformed_tool_use_exhausted', 'Claude gave up after repeated malformed tool calls.'],
    ['budget_exhausted', "Claude stopped: the turn's token budget was exhausted."],
    ['structured_output_retry_exhausted', 'Claude could not produce the requested structured output.'],
    ['tool_deferred_unavailable', 'Claude could not resume a deferred tool call: the tool is no longer available.'],
    ['turn_setup_failed', 'Claude could not start the turn.'],
    [
      'blocking_limit',
      "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.",
    ],
    ['rapid_refill_breaker', 'Claude stopped: the context refilled too quickly after compaction.'],
    [
      'prompt_too_long',
      "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.",
    ],
    ['image_error', 'Claude stopped: an image in the conversation could not be processed.'],
    ['model_error', 'Claude stopped: the model returned an error.'],
  ])('terminal_reason %s has its own words, even on a success envelope', (reason, text) => {
    expect(terminalResultError(reason as SDKResultMessage['terminal_reason'])).toBe(text)
    expect(sdkStopLine(ok({ terminal_reason: reason }), AGENT)).toBe(SDK_STOP_LINE.reason(AGENT, text))
    expect(sdkStopLine(bad('error_during_execution', { terminal_reason: reason }), AGENT)).toBe(
      SDK_STOP_LINE.reason(AGENT, text),
    )
  })

  it('terminal reasons that are not failures have no words', () => {
    for (const r of [
      'completed',
      'max_turns',
      'hook_stopped',
      'stop_hook_prevented',
      'tool_deferred',
      'background_requested',
    ])
      expect(terminalResultError(r as SDKResultMessage['terminal_reason'])).toBeUndefined()
  })
})

describe('the pane stop line wording rules', () => {
  it('nothing from a result or its errors is put in a line, and the thread is named first', () => {
    const secret = 'sk-secret /home/alex/private.txt'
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

  it('internal diagnostics are not listed as the error', () => {
    expect(resultUserFacingError(bad('error_during_execution', { errors: ['[ede_diagnostic] x', 'real'] }))).toBe(
      'real',
    )
    expect(resultUserFacingError(bad('error_during_execution', { errors: ['[ede_diagnostic] x'] }))).toBeUndefined()
    expect(resultUserFacingError(ok({ errors: ['x'] }))).toBeUndefined()
  })

  it('a result with no errors list does not throw', () => {
    expect(
      sdkStopLine({ type: 'result', subtype: 'error_during_execution' } as unknown as SDKResultMessage, AGENT),
    ).toBe(SDK_STOP_LINE.other(AGENT))
  })
})

it('tells the owner to retry a blocking limit with HTTP 429', () => {
  const result = ok({ terminal_reason: 'blocking_limit', api_error_status: 429, is_error: true })
  expect(sdkStopLine(result, AGENT)).toBe(SDK_STOP_LINE.rate(AGENT))
})

describe('the recorded fixtures', () => {
  const lines = async (name: string) => {
    const out: Array<string | null> = []
    for await (const m of replayFixture(name)) if (m.type === 'result') out.push(sdkStopLine(m as never, AGENT))
    return out
  }

  it('simple: one success result, no line', async () => {
    expect(await lines('simple')).toEqual([null])
  })

  it('crash: the stream ends with no result at all, so there is nothing to read and no line (the runner’s exit path tells the owner)', async () => {
    const seen: string[] = []
    for await (const m of replayFixture('crash')) seen.push(m.type)
    expect(seen).not.toContain('result')
    expect(await lines('crash')).toEqual([])
  })
})

describe('the line for a request that had no answer', () => {
  it('names the thread first, says 10 minutes and what to do, and carries nothing from the SDK', () => {
    expect(requestSilenceLine(AGENT)).toBe(
      "Trip: Claude's request has had no answer for 10 minutes, so it was ended. Send again to retry.",
    )
    expect(requestSilenceLine(AGENT).startsWith(`${AGENT}:`)).toBe(true)
  })
})
