// Started by ../leak-guard-vitest.test.ts in a child vitest, never by the suite: leaves the cwd changed.
import { test } from 'vitest'

test('moves the cwd and leaves it', () => {
  process.chdir('/')
})
