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
  ).toContain('Wait a minute')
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
