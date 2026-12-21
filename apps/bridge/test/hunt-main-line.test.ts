import { expect, it } from 'bun:test'
import { mainResultLine } from '../src/supervisor/main-sdk-control.ts'

const limitResult = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: 429,
  terminal_reason: 'completed',
  result: "You've hit your limit · resets 4pm",
  errors: [],
} as never

it('Main (SDK) at its plan usage limit is not told to try again in a minute', () => {
  expect(mainResultLine(limitResult)).not.toContain('in a minute')
})

it('Main (SDK) names the limit and when it resets when a rejected event said so', () => {
  const line = mainResultLine(limitResult, {
    hit: { resetsAt: 1_000_000 + 4 * 3600, type: 'seven_day' },
    nowMs: 1_000_000_000,
  })
  expect(line).toContain('weekly')
  expect(line).toContain('4 hours')
})

it('Main (SDK) still gets the short pause line for a plain 429', () => {
  expect(
    mainResultLine({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 429,
      result: 'Overloaded',
      errors: [],
    } as never),
  ).toContain('in a minute')
})

it('a rejected event that still allows extra usage is not a usage limit; a plain rejected one is, with its kind and reset', async () => {
  const { limitFromEvent } = await import('../src/router/stop-reason-words.ts')
  const info = { status: 'rejected', resetsAt: 1_900_000_000, rateLimitType: 'five_hour' }
  expect(
    limitFromEvent({ type: 'rate_limit_event', rate_limit_info: { ...info, overageStatus: 'allowed' } }),
  ).toBeUndefined()
  expect(limitFromEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } })).toBeUndefined()
  expect(limitFromEvent({ type: 'rate_limit_event', rate_limit_info: info })).toEqual({
    resetsAt: 1_900_000_000,
    type: 'five_hour',
  })
})
