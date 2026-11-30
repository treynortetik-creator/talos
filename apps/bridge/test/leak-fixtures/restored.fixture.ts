// Run by leak-guard.test.ts in a child `bun test`, never by the suite: changes everything the guard watches in beforeAll and puts it
// back in afterAll, as a well-behaved file does. The guard must let it pass.
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'

const was = { cwd: process.cwd(), home: process.env.HOME, setTimeout: globalThis.setTimeout, now: Date.now }
beforeAll(() => {
  process.chdir('/')
  process.env.HOME = '/home/alex-elsewhere'
  process.env.LEAK_FIXTURE_NEW_KEY = 'x'
  setSystemTime(new Date(Date.now() + 20_000))
})
afterAll(() => {
  process.chdir(was.cwd)
  if (was.home === undefined) delete process.env.HOME
  else process.env.HOME = was.home
  delete process.env.LEAK_FIXTURE_NEW_KEY
  setSystemTime()
})

test('runs with everything changed', () => {
  expect(process.cwd()).toBe('/')
})
