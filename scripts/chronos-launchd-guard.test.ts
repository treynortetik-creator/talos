// No test or stray run may ever load or remove Chronos's plists in the real user's launchd. The Chronos installer and uninstaller refuse
// to call the system launchctl (/bin/launchctl) when HOME is not this user's real home from the user database: a pretend HOME's plist
// is not the user's. Here a launchctl stub stands as "the system one" (CHRONOS_SYSTEM_LAUNCHCTL, honoured only with CHRONOS_TEST_MODE=1),
// CHRONOS_REAL_HOME stands in for the user database (same condition), and a uname stub makes the macOS branch run on Linux.
// gate-reads: apps/chronos/*
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const CHRONOS = resolve(__dirname, '..', 'apps', 'chronos')
const made: string[] = []
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function world() {
  const root = mkdtempSync(join(tmpdir(), 'talos-launchd-guard-'))
  made.push(root)
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const calls = join(root, 'launchctl.calls')
  for (const d of [bin, home]) mkdirSync(d)
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  stub('launchctl', `echo "launchctl $*" >> "${calls}"\nexit 0`)
  stub('plutil', 'exit 0')
  stub('uname', 'case "$1" in -s) echo Darwin ;; *) exec /usr/bin/uname "$@" ;; esac')
  const sh = (script: string, args: string[], extra: Record<string, string> = {}) => {
    const h = extra.HOME ?? home
    const r = spawnSync('bash', [join(CHRONOS, script), ...args], {
      encoding: 'utf8',
      input: '',
      cwd: root,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GIT_CONFIG_GLOBAL: '/dev/null',
        PYTHONDONTWRITEBYTECODE: '1',
        CHRONOS_TEST_MODE: '1',
        CHRONOS_SYSTEM_LAUNCHCTL: join(bin, 'launchctl'),
        CHRONOS_LAUNCHAGENTS_DIR: join(home, 'LaunchAgents'),
        ...extra,
        HOME: h,
      },
    })
    return { code: r.status, out: `${r.stdout}${r.stderr}` }
  }
  const anyCall = () => existsSync(calls)
  const plists = () => {
    const d = join(home, 'LaunchAgents')
    return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.plist')) : []
  }
  const other = () => {
    mkdirSync(join(root, 'someone-else'), { recursive: true }) // another user's real home: it exists and is not HOME
    return join(root, 'someone-else')
  }
  return { home, other, sh, anyCall, plists }
}

const install = ['--workspace', 'ws']

describe('the system launchctl and a pretend HOME', () => {
  it('the installer refuses to load, exits 13 and leaves no plist', () => {
    const w = world()
    const r = w.sh('install.sh', install, { CHRONOS_REAL_HOME: w.other() })
    expect(r.code, r.out).toBe(13)
    expect(w.anyCall()).toBe(false)
    expect(w.plists()).toEqual([])
  })

  it('the uninstaller skips the bootout, and still removes its plists', () => {
    const w = world()
    expect(w.sh('install.sh', [...install, '--no-load']).code).toBe(0)
    expect(w.plists()).toHaveLength(2)
    const r = w.sh('uninstall.sh', [], { CHRONOS_REAL_HOME: w.other() })
    expect(r.code, r.out).toBe(0)
    expect(w.anyCall()).toBe(false)
    expect(w.plists()).toEqual([])
  })
})
