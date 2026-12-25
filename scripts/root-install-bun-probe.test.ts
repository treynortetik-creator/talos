// gate-reads: install.sh scripts/install-*.sh
// The root installer's pre-flight runs a trivial script with the bun it found (scripts/install-js.sh, bun_runs_or_problem), so a bun
// that answers --version and then runs nothing is refused before anything is copied, in plain words, instead of failing at the MCP
// server step with a half-made agent. Hostile bunfig.toml/.env files cannot change the answer; a hung bun ends, with its children.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { piece, run, sandbox, which } from './root-install-harness.ts'
import { put, type SB } from './root-install-sched-harness.ts'

const realBun = () => which('bun') as string
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** The check itself, with a bun that is this shell body (the real one is `real`); its scratch folder must be gone afterwards. */
function probe(body: (real: string) => string, env: Record<string, string> = {}, sb: SB = sandbox()) {
  put(sb, 'bun', body(realBun()))
  const tmp = join(sb.root, 'tmp')
  mkdirSync(tmp)
  const r = piece('install-js.sh', 'bun_runs_or_problem', { HOME: sb.home, TMPDIR: tmp, ...env }, { path: sb.bin })
  expect(r.code, r.out).toBe(0)
  expect(readdirSync(tmp)).toEqual([])
  expect(readdirSync(sb.home).filter((n) => !/bunfig|^\.env$/.test(n))).toEqual([]) // nothing written in the home folder
  return r.out
}

describe('root install.sh pre-flight: bun must run a script, not only answer --version', () => {
  it(
    'a bun that runs nothing is refused before anything is copied, with the problem and the fix in plain words',
    () => {
      const sb = sandbox()
      put(sb, 'bun', `case "$1" in --version) exec "${realBun()}" --version ;; esac\nexit 1`)
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code, r.out).not.toBe(0)
      expect(r.out).toMatch(/Bun .* answers --version but cannot run a script/)
      expect(r.out).toContain('Reinstall it: curl -fsSL https://bun.sh/install | bash')
      expect(r.out).toContain('Nothing was changed')
      expect(existsSync(sb.agent)).toBe(false)
    },
    scaled(120_000),
  )

  it('a bun that hangs is stopped at the time limit, and so are its children', () => {
    const hung = (secs: number) => {
      const sb = sandbox()
      const pids = join(sb.root, 'hang.pids')
      const hang = `echo $$ > "${pids}"\nsleep 300 &\necho $! >> "${pids}"\nwait`
      const out = probe(() => hang, { TALOS_INSTALL_BUN_PROBE_SECS: String(secs) }, sb)
      expect(out).toMatch(new RegExp(`^PROBLEM .*did not finish a one-line script within ${secs} seconds`))
      return existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : []
    }
    // on a busy machine the stand-in may be stopped before it has written both numbers down: then once more, with longer
    const first = hung(1)
    const pids = first.length === 2 ? first : hung(8)
    expect(pids).toHaveLength(2)
    for (const pid of pids) expect(alive(pid), `pid ${pid}`).toBe(false)
  })

  it('a hostile bunfig.toml and .env in the home folder change nothing', () => {
    const sb = sandbox()
    for (const f of ['.bunfig.toml', 'bunfig.toml'])
      writeFileSync(join(sb.home, f), 'preload = ["/nonexistent/preload.ts"]\n')
    writeFileSync(join(sb.home, '.env'), 'BUN_CONFIG_VERBOSE_FETCH=curl\nNODE_OPTIONS=--bad\n')
    // proof that the files are hostile: bun run from there with that home does not print the line
    const direct = spawnSync(realBun(), ['-e', 'console.log("talos-bun-ok")'], {
      cwd: sb.home,
      encoding: 'utf8',
      env: { PATH: sb.bin, HOME: sb.home },
    })
    expect(direct.stdout.trim()).not.toBe('talos-bun-ok')
    expect(probe((real) => `exec "${real}" "$@"`, {}, sb)).toBe('')
  })

  it.each<[string, (real: string, home: string) => string]>([
    ['a slow one', (real) => `sleep 0.3\nexec "${real}" "$@"`],
    [
      'a version-manager shim that needs the real HOME (tried once more with it)',
      (real, home) =>
        `[ "$HOME" = "${home}" ] || { echo "shim: no version selected here" >&2; exit 126; }\nexec "${real}" "$@"`,
    ],
    ['one that warns on stderr', (real) => `echo "warning: a config file looks old" >&2\nexec "${real}" "$@"`],
  ])('a good bun passes: %s', (_name, body) => {
    const sb = sandbox()
    expect(probe((real) => body(real, sb.home), {}, sb)).toBe('')
  })
})
