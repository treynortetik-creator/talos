import { expect, it } from 'bun:test'
import { sdkStopLine } from '../src/sdk-thread/stop-reason.ts'
import { mainResultLine } from '../src/supervisor/main-sdk-control.ts'

const limitResult = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: 429,
  terminal_reason: 'completed',
  result: "You've hit your limit · resets 4pm",
} as never

const NOW = 1_000_000_000
const hitAt = (type: string, hours: number) => ({ hit: { resetsAt: NOW / 1000 + hours * 3600, type }, nowMs: NOW })

it('Main and threads give the local reset time and say when to resume by hand', () => {
  for (const [type, hours, zone, clock] of [
    ['five_hour', 5, 'UTC', '6:46 pm'],
    ['five_hour', 5, 'Asia/Tokyo', '3:46 am'],
    ['seven_day', 24, 'Europe/Berlin', '2:46 pm'],
    ['seven_day', 48, 'UTC', '1:46 pm'],
  ] as const) {
    const limit = { ...hitAt(type, hours), zone }
    for (const line of [mainResultLine(limitResult, limit), sdkStopLine(limitResult, 'Agent', limit)]) {
      expect(line).toContain(`at ${clock}`)
      expect(line).not.toContain('in a minute')
      expect(line).toContain(type === 'five_hour' ? '5-hour' : 'weekly')
      expect(line?.includes('Send "continue" after your limit resets.')).toBe(hours > 24)
    }
  }
  expect(mainResultLine(limitResult)).toContain('Send "continue" after your limit resets.')
})
