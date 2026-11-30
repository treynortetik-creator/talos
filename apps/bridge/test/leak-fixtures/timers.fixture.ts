// Run by leak-guard.test.ts in a child `bun test`, never by the suite: replaces setTimeout (fake timers left on) and Date.now.
import { test } from 'bun:test'

test('replaces setTimeout and Date.now and leaves them', () => {
  globalThis.setTimeout = ((f: () => void) => f()) as unknown as typeof setTimeout
  Date.now = () => 1
})
