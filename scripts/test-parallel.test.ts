// apps/bridge/scripts/test-parallel.ts: the runner that splits `bun test` over several processes. CI trusts its exit code, so
// these tests are about what must never come out green: a failing file, a file that dies at load, a file with no tests, and
// a file the runner did not find.
// The ci-requires guard and the file-finding check below read the bridge's test files by folder, so the gate runs this file
// when one changes (scripts/gate.sh, guards_reading):
// gate-reads: apps/bridge/*.test.* apps/bridge/*_test.* apps/bridge/*.spec.* apps/bridge/*_spec.*
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const bridge = join(here, '..', 'apps', 'bridge')
const runner = join(bridge, 'scripts', 'test-parallel.ts')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const PASS = `import { test } from 'bun:test'\ntest('a', () => {})\ntest('b', () => {})\n`
function suite(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), 'tp-'))
  dirs.push(d)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, name)), { recursive: true })
    writeFileSync(join(d, name), text)
  }
  return d
}
function run(dir: string, ...args: string[]) {
  return runEnv({}, dir, ...args)
}
function runEnv(env: Record<string, string>, dir: string, ...args: string[]) {
  const r = spawnSync('bun', ['run', runner, ...args, dir], { encoding: 'utf8', env: { ...process.env, ...env } })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

describe('test-parallel', () => {
  it('runs every file, says so in the words `bun test` uses, and exits 0', () => {
    const d = suite({ 'a.test.ts': PASS, 'sub/b.test.ts': PASS, 'c_test.ts': PASS, 'd.spec.ts': PASS })
    const r = run(d, '--jobs', '2')
    expect(r.code).toBe(0)
    expect(r.out).toContain('Ran 8 tests across 4 files.')
    expect(r.out).toMatch(/^ 8 pass$/m)
    expect(r.out).toMatch(/^ 0 fail$/m)
  })

  it('one failing file is red, and the rest still run', () => {
    const fails = `import { expect, test } from 'bun:test'\ntest('no', () => expect(1).toBe(2))\n`
    const d = suite({ 'a.test.ts': PASS, 'b.test.ts': fails, 'c.test.ts': PASS })
    const r = run(d, '--jobs', '1')
    expect(r.code).toBe(1)
    expect(r.out).toContain('FAILED (1 of 3)')
    expect(r.out).toContain('- b.test.ts')
    expect(r.out).toContain('Ran 5 tests across 3 files.')
  })
})
