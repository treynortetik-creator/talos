// Started by ../leak-guard-vitest.test.ts in a child vitest, never by the suite: leaves TZ changed and one key added.
import { test } from 'vitest'

test('changes the env and leaves it', () => {
  process.env.TZ = process.env.TZ === 'UTC' ? 'Etc/GMT+5' : 'UTC'
  process.env.LEAK_FIXTURE_NEW_KEY = 'value-that-must-not-be-printed'
})
