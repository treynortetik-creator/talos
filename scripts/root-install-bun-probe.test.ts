// gate-reads: install.sh scripts/install-*.sh
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { piece, run, sandbox, which } from './root-install-harness.ts'
import { put, type SB } from './root-install-sched-harness.ts'

const realBun = () => which('bun') as string
function probe(sb: SB) {
  put(sb, 'bun', `exec "${realBun()}" "$@"`)
  const tmp = join(sb.root, 'tmp')
  mkdirSync(tmp)
  const r = piece('install-js.sh', 'bun_runs_or_problem', { HOME: sb.home, TMPDIR: tmp }, { path: sb.bin })
  expect(r.code, r.out).toBe(0)
  expect(readdirSync(tmp)).toEqual([])
  expect(readdirSync(sb.home).filter((n) => !/bunfig|^\.env$/.test(n))).toEqual([]) // nothing written in the home folder
  return r.out
}

describe('root install.sh pre-flight: bun must run a script, not only answer --version', () => {
  it(
    'a bun that runs nothing is refused before anything is copied',
    () => {
      const sb = sandbox()
      put(sb, 'bun', `case "$1" in --version) exec "${realBun()}" --version ;; esac\nexit 1`)
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code, r.out).not.toBe(0)
      expect(r.out).toMatch(/Bun .* answers --version but cannot run a script/)
      expect(existsSync(sb.agent)).toBe(false)
    },
    scaled(120_000),
  )

  it('a hostile bunfig.toml and .env in the home folder change nothing', () => {
    const sb = sandbox()
    for (const f of ['.bunfig.toml', 'bunfig.toml'])
      writeFileSync(join(sb.home, f), 'preload = ["/nonexistent/preload.ts"]\n')
    writeFileSync(join(sb.home, '.env'), 'BUN_CONFIG_VERBOSE_FETCH=curl\nNODE_OPTIONS=--bad\n')
    expect(probe(sb)).toBe('')
  })
})
