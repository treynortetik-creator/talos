// Run by leak-guard.test.ts in a child `bun test`, never by the suite: leaves HOME changed and one key added.
import { expect, test } from 'bun:test'

test('changes the env and leaves it', () => {
  process.env.HOME = '/home/alex-elsewhere'
  process.env.LEAK_FIXTURE_NEW_KEY = 'value-that-must-not-be-printed'
  expect(process.env.HOME).toBe('/home/alex-elsewhere')
})
