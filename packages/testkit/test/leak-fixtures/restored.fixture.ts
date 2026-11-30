// Started by ../leak-guard-vitest.test.ts in a child vitest, never by the suite: changes everything the guard watches in beforeAll
// and puts it back in afterAll, as a well-behaved file does. The guard must let it pass.
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

const was = { cwd: process.cwd(), tz: process.env.TZ }
beforeAll(() => {
  process.chdir('/')
  process.env.TZ = 'UTC'
  process.env.LEAK_FIXTURE_NEW_KEY = 'x'
  vi.useFakeTimers()
})
afterAll(() => {
  vi.useRealTimers()
  process.chdir(was.cwd)
  if (was.tz === undefined) delete process.env.TZ
  else process.env.TZ = was.tz
  delete process.env.LEAK_FIXTURE_NEW_KEY
})

test('runs with everything changed', () => {
  expect(process.cwd()).toBe('/')
})
