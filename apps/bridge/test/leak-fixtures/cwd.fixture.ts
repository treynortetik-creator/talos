// Run by leak-guard.test.ts in a child `bun test`, never by the suite (the name has no .test): leaves the cwd changed.
import { test } from 'bun:test'

test('moves the cwd and leaves it', () => {
  process.chdir('/')
})
