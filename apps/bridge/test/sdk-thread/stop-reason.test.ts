import { expect, it } from 'bun:test'
import { sdkStopLine } from '../../src/sdk-thread/stop-reason.ts'

it('an API error in a success envelope is reported without exposing private output', () => {
  const secret = 'private diagnostic'
  const line = sdkStopLine(
    { type: 'result', subtype: 'success', api_error_status: 529, result: secret, errors: [secret] } as never,
    'Trip',
  )
  expect(line).not.toBeNull()
  expect(line).not.toContain(secret)
})
