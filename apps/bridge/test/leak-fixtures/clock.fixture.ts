// Run by leak-guard.test.ts in a child `bun test`, never by the suite: moves the wall clock 20 s ahead and leaves it.
import { setSystemTime, test } from 'bun:test'

test('moves the system time and leaves it', () => {
  setSystemTime(new Date(Date.now() + 20_000))
})
