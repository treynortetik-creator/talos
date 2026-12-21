import { expect, it } from 'bun:test'
import { mainResultLine } from '../src/supervisor/main-sdk-control.ts'

const r = (status: number) =>
  ({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: status,
    terminal_reason: 'completed',
    result: 'Invalid API key',
    errors: [],
  }) as never

it('Main (SDK): a turn that told the sign-in line posts no stop line', () => {
  expect(mainResultLine(r(401), undefined, true)).toBeUndefined()
})

it('Main (SDK): a 401 or 403 the sign-in line did not cover keeps its stop line', () => {
  expect(mainResultLine(r(401))).toContain('stopped')
  expect(mainResultLine(r(403))).toContain('stopped')
})
