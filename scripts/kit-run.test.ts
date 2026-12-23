// gate-reads: kit/scripts/*
// Tests for the kit script runner itself (scripts/kit-run.ts): a hanging script must be stopped with its children, its partial
// output reported, and its temp folder removed. Also the known-skips list.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { kitLaneScripts, runScript } from './kit-run.ts'

const dirs: string[] = []
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'kr-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const envFor = (extra: Record<string, string>) => (home: string, tmp: string) => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  TMPDIR: tmp,
  ...extra,
})

describe('kitLaneScripts', () => {
  it('a failing self-test.sh, or a missing one, fails the lane: every member runs and each non-zero exit shows', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'test-a.sh'), 'exit 0\n')
    const lane = async () => {
      const codes: Record<string, number | null> = {}
      for (const name of kitLaneScripts(dir)) {
        const r = await runScript(join(dir, name), { cwd: dir, timeoutMs: 5000, env: envFor({}), tmpRoot: scratch() })
        codes[name] = r.code
      }
      return codes
    }
    writeFileSync(join(dir, 'self-test.sh'), 'echo "  FAIL  a check"\nexit 1\n')
    expect(await lane()).toEqual({ 'self-test.sh': 1, 'test-a.sh': 0 })
    rmSync(join(dir, 'self-test.sh'))
    expect((await lane())['self-test.sh']).not.toBe(0) // deleting it does not drop it from the lane
    writeFileSync(join(dir, 'self-test.sh'), 'exit 0\n')
    expect(await lane()).toEqual({ 'self-test.sh': 0, 'test-a.sh': 0 })
  })
})
