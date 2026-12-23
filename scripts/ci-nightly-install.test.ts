// scripts/ci-nightly-install.sh: the LaunchAgents of the nightly, the hostile nightly and their watchdogs. 2026-12: the two agents ran a
// script in ~/.cache/talos-ci/wt-nightly, which was removed; launchd then failed with exit 78 for a week and nothing alerted. Every
// path and launchctl call here is a sandbox or a stub; never the real ~/Library/LaunchAgents or launchctl.
import { spawnSync } from 'node:child_process'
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
})
