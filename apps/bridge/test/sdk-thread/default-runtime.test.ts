import { afterEach, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { effectiveRuntime } from '../../src/sdk-thread/default-runtime.ts'

test('the owner choice takes precedence over fleet lead and the default', () => {
  for (const on of [true, false]) {
    for (const runtime of ['cli', 'sdk'] as const)
      expect(effectiveRuntime({}, { runtime, session_opts: { fleet_lead: true } }, on)).toBe(runtime)
    expect(effectiveRuntime({}, { session_opts: { fleet_lead: true } }, on)).toBe('cli')
    expect(effectiveRuntime({}, {}, on)).toBe(on ? 'sdk' : 'cli')
  }
})

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
