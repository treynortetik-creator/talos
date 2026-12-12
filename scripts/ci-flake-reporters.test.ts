// The flake reporter CI gives Vitest (scripts/ci-flake-vitest.ts): with one retry,
// a test that fails once and then passes is green, and the reporter appends "<test>\t<file>" to CI_FLAKE_FILE so ci-local.sh can
// say "passed on retry" and keep logs/flakes.tsv. A test that fails twice stays red and is not a flake. The runner is run for
// real on a test written into a temp folder, which fails on its first run there and passes on the next.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanEnv } from './ci-test-env'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'flk-'))
  dirs.push(d)
  return d
}
const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : [])
/** A test body that fails the first time it runs in `d` and passes after that; `always` fails every time. */
const flips = (d: string, always = false) => `const first = !existsSync(${JSON.stringify(join(d, 'mark'))})
  appendFileSync(${JSON.stringify(join(d, 'mark'))}, 'run\\n')
  expect(${always ? 'true' : 'first'}).toBe(false)`

describe('ci-flake-vitest.ts with --retry=1', () => {
  const vitest = (d: string, env: Record<string, string>) =>
    spawnSync(
      join(root, 'node_modules/.bin/vitest'),
      [
        'run',
        '--root',
        d,
        '--globals',
        '--retry=1',
        '--reporter=default',
        `--reporter=${join(here, 'ci-flake-vitest.ts')}`,
      ],
      { cwd: root, encoding: 'utf8', env: { ...cleanEnv(), ...env } },
    )
  const write = (d: string, always = false) =>
    writeFileSync(
      join(d, 'a.test.ts'),
      `import { appendFileSync, existsSync } from 'node:fs'\ndescribe('group', () => {\n  test('steady', () => {})\n  test('flips once', () => {\n  ${flips(d, always)}\n  })\n})\n`,
    )

  it('a test that passes on its retry is green and is written to CI_FLAKE_FILE with its file', () => {
    const d = temp()
    write(d)
    const r = vitest(d, { CI_FLAKE_FILE: join(d, 'flakes') })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(lines(join(d, 'mark'))).toHaveLength(2)
    expect(lines(join(d, 'flakes'))).toEqual(['group > flips once\ta.test.ts'])
  }, 60_000)

  it('a test that fails twice is red and is not a flake', () => {
    const d = temp()
    write(d, true)
    const r = vitest(d, { CI_FLAKE_FILE: join(d, 'flakes') })
    expect(r.status).toBe(1)
    expect(lines(join(d, 'flakes'))).toEqual([])
  }, 60_000)
})
