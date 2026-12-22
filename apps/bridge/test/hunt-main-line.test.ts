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

const NOW = 1_000_000_000
const hitAt = (type: string, hours: number) => ({ hit: { resetsAt: NOW / 1000 + hours * 3600, type }, nowMs: NOW })

it('the usage line names the reset clock time in the owner zone, for weekly and 5-hour limits, in Main and in a thread', async () => {
  const { sdkStopLine } = await import('../src/sdk-thread/stop-reason.ts')
  // NOW is 1970-01-12 13:46:40Z. +5h = 18:46:40Z; +8h10m ~ 21:56Z.
  for (const [type, hours, zone, clock] of [
    ['five_hour', 5, 'UTC', '6:46 pm'],
    ['five_hour', 5, 'Asia/Tokyo', '3:46 am'],
    ['seven_day', 8, 'Europe/Berlin', '10:46 pm'],
  ] as const) {
    const limit = { ...hitAt(type, hours), zone }
    const main = mainResultLine(limitResult, limit) as string
    const thread = sdkStopLine(limitResult as never, 'Alpha', undefined, limit) as string
    for (const line of [main, thread]) {
      expect(line).toContain(`at ${clock}`)
      expect(line).not.toContain('in a minute')
    }
    expect(main).toContain(type === 'five_hour' ? '5-hour' : 'weekly')
    expect(thread).toContain(type === 'five_hour' ? '5-hour' : 'weekly')
  }
})

it('a plain 429 with no usage evidence stays a short pause in Main and in a thread', async () => {
  const { sdkStopLine, SDK_STOP_LINE } = await import('../src/sdk-thread/stop-reason.ts')
  const plain = {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 429,
    result: 'Overloaded',
    errors: [],
  } as never
  expect(mainResultLine(plain, { nowMs: NOW, zone: 'UTC' })).toContain('in a minute')
  expect(sdkStopLine(plain, 'Alpha', undefined, { nowMs: NOW, zone: 'UTC' })).toBe(SDK_STOP_LINE.rate('Alpha'))
})

it('a reset days away is told with its weekday and in days, not hundreds of hours', () => {
  const limit = { hit: { resetsAt: NOW / 1000 + 6 * 86_400 + 7 * 3600, type: 'seven_day' }, nowMs: NOW, zone: 'UTC' }
  // NOW is Monday 1970-01-12 13:46:40Z; +6d 7h is Sunday 20:46Z
  const line = mainResultLine(limitResult, limit) as string
  expect(line).toContain('It resets on Sun at 8:46 pm, in about 6 days.')
  expect(line).not.toContain('hours')
})

it('rememberLimit keeps a rejected hit until its reset or an allowed event for that limit', async () => {
  const { rememberLimit } = await import('../src/router/stop-reason-words.ts')
  const rej = (type: string) => ({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt: NOW / 1000 + 100, rateLimitType: type },
  })
  const hit = rememberLimit(undefined, rej('seven_day'), NOW)
  expect(hit).toEqual({ resetsAt: NOW / 1000 + 100, type: 'seven_day' })
  expect(rememberLimit(hit, { type: 'result' }, NOW)).toEqual(hit)
  expect(rememberLimit(hit, { type: 'result' }, NOW + 200_000)).toBeUndefined()
  const other = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' } }
  expect(rememberLimit(hit, other, NOW)).toEqual(hit)
  expect(
    rememberLimit(
      hit,
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day' } },
      NOW,
    ),
  ).toBeUndefined()
})
