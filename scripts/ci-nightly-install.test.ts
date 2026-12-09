// scripts/ci-nightly-install.sh: the LaunchAgents of the nightly, the hostile nightly and their watchdogs. 2026-12: the two agents ran a
// script in ~/.cache/talos-ci/wt-nightly, which was removed; launchd then failed with exit 78 for a week and nothing alerted. Every
// path and launchctl call here is a sandbox or a stub; never the real ~/Library/LaunchAgents or launchctl.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const installer = join(here, 'ci-nightly-install.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function install(extra: string[] = [], env: Record<string, string> = {}, stub = '') {
  const T = mkdtempSync(join(tmpdir(), 'nightly-install-'))
  dirs.push(T)
  const home = join(T, 'home')
  const agents = join(T, 'agents')
  const bin = join(T, 'bin')
  mkdirSync(join(home, '.cache', 'talos-ci'), { recursive: true })
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'launchctl'),
    `#!/bin/bash
echo "$*" >> "${T}/launchctl.calls"
${stub}`,
    { mode: 0o755 },
  )
  chmodSync(join(bin, 'launchctl'), 0o755)
  const r = spawnSync('bash', [installer, ...extra], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      CI_NIGHTLY_AGENTS_DIR: agents,
      CI_REPO: 'owner/talos-app',
      ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace('@BIN@', bin)])),
    },
    encoding: 'utf8',
    timeout: 60_000,
  })
  const plists = existsSync(agents) ? readdirSync(agents).filter((f) => f.endsWith('.plist')) : []
  const text = (f: string) => readFileSync(join(agents, f), 'utf8')
  const calls = existsSync(join(T, 'launchctl.calls')) ? readFileSync(join(T, 'launchctl.calls'), 'utf8') : ''
  return { T, home, agents, r, plists, text, calls }
}

// every <string> of a plist, with the key it follows (ProgramArguments entries are keyed "ProgramArguments")
function strings(xml: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  let key = ''
  for (const m of xml.matchAll(/<key>([^<]*)<\/key>|<string>([^<]*)<\/string>|<array>|<\/array>/g)) {
    if (m[1] !== undefined) key = m[1]
    else if (m[2] !== undefined)
      out.push({
        key,
        value: m[2].replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&'),
      })
  }
  return out
}

describe('ci-nightly-install.sh', () => {
  it('writes the four agents with the 02:17, 04:43, 02:45 and 05:10 times, and the scripts they run, and loads nothing by default', () => {
    const s = install()
    expect(s.r.status, s.r.stderr).toBe(0)
    expect(s.plists.sort()).toEqual([
      'com.talos.ci-hostile.plist',
      'com.talos.ci-nightly.plist',
      'com.talos.ci-watchdog-hostile.plist',
      'com.talos.ci-watchdog-nightly.plist',
    ])
    const when = (f: string) => {
      const x = s.text(f)
      return `${/<key>Hour<\/key>\s*<integer>(\d+)/.exec(x)?.[1]}:${/<key>Minute<\/key>\s*<integer>(\d+)/.exec(x)?.[1]}`
    }
    expect(when('com.talos.ci-nightly.plist')).toBe('2:17')
    expect(when('com.talos.ci-hostile.plist')).toBe('4:43')
    expect(when('com.talos.ci-watchdog-nightly.plist')).toBe('2:45')
    expect(when('com.talos.ci-watchdog-hostile.plist')).toBe('5:10')
    expect(s.text('com.talos.ci-watchdog-hostile.plist')).toContain('ci-nightly-watchdog.sh')
    expect(s.text('com.talos.ci-hostile.plist')).toContain('hostile')
    expect(s.calls).toBe('') // no launchctl without --load
    expect(s.r.stdout).toContain('launchctl bootstrap') // the exact commands to run, printed
    const dir = join(s.home, '.talos-ci-launchd', 'scripts')
    for (const f of ['ci-nightly.sh', 'ci-nightly-watchdog.sh', 'ci-runner/gh-account.sh', 'ci-runner/nightly-lock.sh'])
      expect(existsSync(join(dir, f)), f).toBe(true)
  })

  it('no agent points its program, arguments or WorkingDirectory into the CI cache or a git worktree (it fails if they go back to wt-nightly)', () => {
    const s = install()
    const cache = join(s.home, '.cache', 'talos-ci')
    const stable = join(s.home, '.talos-ci-launchd')
    for (const f of s.plists) {
      const x = s.text(f)
      expect(x, f).not.toContain('wt-nightly')
      expect(x, f).not.toContain('<key>WorkingDirectory</key>') // a directory that vanishes is exit 78 before any script runs
      for (const { key, value } of strings(x)) {
        if (key !== 'ProgramArguments' && key !== 'Program' && key !== 'WorkingDirectory') continue
        expect(value.startsWith(cache), `${f} ${key}: ${value}`).toBe(false)
        // the sandbox HOME may itself sit under a .cache/talos-ci TMPDIR (the gate's): judge only what follows it
        if (value.startsWith('/') && value !== '/bin/bash')
          expect(value.startsWith(s.home), `${f} ${key}: ${value}`).toBe(true)
        expect(value.startsWith(s.home) ? value.slice(s.home.length) : value, `${f} ${key}`).not.toMatch(
          /(\.cache\/talos-ci|\/wt\/|wt-[a-z]+\/)/,
        )
      }
      // the one script it runs is a file of the stable install dir
      const scripts = strings(x).filter((v) => v.key === 'ProgramArguments' && v.value.endsWith('.sh'))
      expect(scripts, f).toHaveLength(1)
      expect(scripts[0].value.startsWith(`${stable}/`), scripts[0].value).toBe(true)
    }
  })

  it('also with TALOS_CI_CACHE set elsewhere: a stable dir inside that cache is refused, never written', () => {
    const T = mkdtempSync(join(tmpdir(), 'nightly-install-c-'))
    dirs.push(T)
    const cache = join(T, 'cache')
    mkdirSync(cache, { recursive: true })
    const s = install([], {
      TALOS_CI_CACHE: cache,
      CI_NIGHTLY_INSTALL_DIR: join(cache, 'wt-nightly'),
    })
    expect(s.r.status).not.toBe(0)
    expect(s.r.stderr).toContain('cache')
    expect(existsSync(join(cache, 'wt-nightly'))).toBe(false)
    expect(s.plists).toEqual([])
  })

  it('a stable dir inside a git worktree is refused', () => {
    const T = mkdtempSync(join(tmpdir(), 'nightly-install-g-'))
    dirs.push(T)
    spawnSync('git', ['init', '-q', join(T, 'repo')])
    const s = install([], { CI_NIGHTLY_INSTALL_DIR: join(T, 'repo', 'sub') })
    expect(s.r.status).not.toBe(0)
    expect(s.r.stderr).toContain('git')
    expect(s.plists).toEqual([])
  })

  it('a launchd-level failure still alerts: with the installed script gone, the agent writes an alert and a log line and exits 78', () => {
    const cache = join(tmpdir(), `nightly-install-cache-${process.pid}`)
    dirs.push(cache)
    const s = install([], { TALOS_CI_CACHE: cache })
    expect(s.r.status, s.r.stderr).toBe(0)
    rmSync(join(s.home, '.talos-ci-launchd'), { recursive: true, force: true }) // the checkout vanished
    for (const f of s.plists) {
      const st = strings(s.text(f))
      const args = st.filter((v) => v.key === 'ProgramArguments').map((v) => v.value)
      const env = st.find((v) => v.key === 'TALOS_CI_CACHE')?.value // launchd gives the job the plist's environment
      expect(env, f).toBe(cache)
      const r = spawnSync(args[0], args.slice(1), {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: s.home,
          TALOS_CI_CACHE: env as string,
        },
        encoding: 'utf8',
        timeout: 30_000,
      })
      expect(r.status, f).toBe(78)
    }
    const files = readdirSync(join(cache, 'alerts')).filter((f) => f.endsWith('.txt'))
    expect(files).toHaveLength(4)
    const text = readFileSync(join(cache, 'alerts', files[0]), 'utf8')
    expect(text).toContain('launchd')
    expect(text).toContain('missing')
    expect(readFileSync(join(cache, 'logs', 'ci-nightly.log'), 'utf8')).toContain('exit 78')
  })

  it('--load boots out then bootstraps each agent through launchctl (a stub here), and reinstalling is the same result', () => {
    const s = install(['--load'])
    expect(s.r.status, s.r.stderr).toBe(0)
    const lines = s.calls.trim().split('\n')
    expect(lines.filter((l) => l.startsWith('bootout'))).toHaveLength(4)
    expect(lines.filter((l) => l.startsWith('bootstrap'))).toHaveLength(4)
    for (const l of lines) expect(l).toContain('gui/')
    expect(s.calls).toContain(join(s.agents, 'com.talos.ci-watchdog-nightly.plist'))
  })

  it("--load with a HOME that is not the user's own, and the stub as the system launchctl: nothing is bootstrapped or booted out, and it says why", () => {
    const T = mkdtempSync(join(tmpdir(), 'nightly-install-s-'))
    dirs.push(T)
    const real = join(T, 'realhome')
    mkdirSync(real, { recursive: true })
    const s = install(['--load'], {
      CHRONOS_TEST_MODE: '1',
      CHRONOS_SYSTEM_LAUNCHCTL: '@BIN@/launchctl', // the stub is the system one
      CHRONOS_REAL_HOME: real,
    })
    expect(s.r.status).toBe(13)
    expect(s.r.stderr).toContain('not your own home folder')
    expect(s.calls).toBe('')
    expect(s.plists).toEqual([])
  })

  it('R1-5: a relative install dir, cache or agents dir is refused at once (it used to loop forever)', () => {
    for (const env of [
      { CI_NIGHTLY_INSTALL_DIR: 'rel/dir' },
      { CI_NIGHTLY_INSTALL_DIR: 'rel' },
      { TALOS_CI_CACHE: 'rel/cache' },
      { CI_NIGHTLY_AGENTS_DIR: 'rel/agents' },
    ]) {
      const s = install([], env)
      expect(s.r.error, JSON.stringify(env)).toBeUndefined() // not timed out
      expect(s.r.status, JSON.stringify(env)).toBe(1)
      expect(s.r.stderr).toContain('absolute')
    }
  })

  it('R1-3: writes <install>/installed with the sha256 of each copied file, as nightly-check compares them', () => {
    const s = install()
    expect(s.r.status, s.r.stderr).toBe(0)
    const lines = readFileSync(join(s.home, '.talos-ci-launchd', 'installed'), 'utf8')
      .trim()
      .split('\n')
    expect(lines).toHaveLength(4)
    for (const l of lines) {
      const [sha, rel] = l.split(/\s+/)
      const src = readFileSync(join(here, rel.replace(/^scripts\//, '')))
      expect(sha).toBe(createHash('sha256').update(src).digest('hex'))
    }
  })

  it('--load tries each agent on its own: a bootstrap that fails once is retried, one that never loads is said and the others still load', () => {
    const stub = `n="${'${0%/*}'}/.n"
case "$1" in
  bootstrap)
    case "$3" in
      *watchdog-nightly*) echo "Bootstrap failed: 5: Input/output error" >&2; exit 5 ;;
      *ci-hostile*) c=$(cat "$n" 2>/dev/null || echo 0); echo $((c + 1)) > "$n"; [ "$c" -ge 2 ] || { echo "Bootstrap failed: 5" >&2; exit 5; } ;;
    esac ;;
esac
exit 0
`
    const s = install(['--load'], { CI_NIGHTLY_LOAD_TRIES: '3', CI_NIGHTLY_LOAD_PAUSE_S: '0' }, stub)
    expect(s.r.status).toBe(1)
    const boots = s.calls.split('\n').filter((l) => l.startsWith('bootstrap'))
    expect(boots.filter((l) => l.includes('ci-hostile'))).toHaveLength(3) // twice refused, then loaded
    expect(boots.filter((l) => l.includes('watchdog-nightly'))).toHaveLength(3) // all its tries
    expect(boots.filter((l) => l.includes('ci-nightly.plist'))).toHaveLength(1)
    expect(boots.filter((l) => l.includes('watchdog-hostile'))).toHaveLength(1) // after the failed one: not abandoned
    expect(s.r.stdout).toContain('loaded com.talos.ci-hostile (try 3)')
    expect(s.r.stdout).toContain('loaded com.talos.ci-watchdog-hostile')
    expect(s.r.stderr).toContain('NOT loaded: com.talos.ci-watchdog-nightly after 3 tries')
  })
})
