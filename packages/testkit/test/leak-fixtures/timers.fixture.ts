// Started by ../leak-guard-vitest.test.ts in a child vitest, never by the suite: leaves fake timers on.
import { test, vi } from 'vitest'

test('turns fake timers on and leaves them', () => {
  vi.useFakeTimers()
})
