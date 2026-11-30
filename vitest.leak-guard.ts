// The vitest leak guard (packages/testkit/src/leak-guard.ts), one setup file for every project of vitest.config.ts. Vitest runs a
// setup file before each test file, so the snapshot is taken here, after the other setup files (list this one LAST) and before the
// test file's own top-level code; a test file that leaves cwd, env, the clock, timers, umask or the time zone changed, or leaves a tmux server of its own
// running, fails at that
// file, in an afterAll, naming what leaked. Vitest runs afterAll hooks in reverse, so this one, registered before any hook of the
// test file, runs after the file's own restores.
//
// jsdom (the web project): cwd, env, the clock and the timer functions mean the same there, so every check stays on.
import { relative } from 'node:path'
import { afterAll, expect, vi } from 'vitest'
import { leakMessage, leaksSince, snapshot } from './packages/testkit/src/leak-guard.ts'
import { tmuxLeftovers } from './packages/testkit/src/tmux-owned.ts'

const startedAt = snapshot()

afterAll(() => {
  const leaks = [...leaksSince(startedAt), ...tmuxLeftovers()]
  if (vi.isFakeTimers() && !leaks.some((l) => l.startsWith('fake timers left on'))) leaks.push('fake timers left on')
  if (leaks.length > 0)
    throw new Error(leakMessage(relative(startedAt.cwd, expect.getState().testPath ?? 'a test file'), leaks))
})
