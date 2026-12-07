import { expect, it } from 'bun:test'
import {
  nextStartRetryMs,
  START_RETRY_DELAYS_S,
  type StartFailCause,
  startRetryable,
} from '../../src/sdk-thread/start-retry.ts'

it('retries only the causes that can clear by themselves', () => {
  const yes: StartFailCause[] = ['hook_missing', 'launch_threw', 'init_timeout', 'init_error', 'ended_starting']
  const no: StartFailCause[] = [
    'plan_refused',
    'options_refused',
    'before_start_refused',
    'account_refused',
    'group_alive',
    'crash_loop',
  ]
  for (const c of yes) expect(startRetryable(c)).toBe(true)
  for (const c of no) expect(startRetryable(c)).toBe(false)
  expect(startRetryable(undefined)).toBe(false)
  expect(startRetryable('something new' as StartFailCause)).toBe(false)
})

it('backs off 30 s, 2 min, 10 min, then 30 min, for eight tries', () => {
  expect(START_RETRY_DELAYS_S).toHaveLength(8)
  expect([0, 1, 2, 3, 7].map(nextStartRetryMs)).toEqual([30_000, 120_000, 600_000, 1_800_000, 1_800_000])
  expect(nextStartRetryMs(8)).toBeNull()
})
