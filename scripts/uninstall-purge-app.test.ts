// gate-reads: kit/* apps/chronos/launchd-guard.sh
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO, type Sandbox, sandbox, which } from './root-install-harness.ts'
import { runAsync } from './run-async.ts'

const KIT = join(REPO, 'kit')
const HELPER = 'com.talos.supervise'
const RELAY = 'com.talos.relay-local'
const STAND_IN = 'com.talos.fleet-supervise'

type World = Sandbox & { app: string; agents: string; state: string }

function world(): World {
  const sb = sandbox()
  symlinkSync(which('rmdir') as string, join(sb.bin, 'rmdir'))
  const app = join(sb.home, '.config', 'talos', 'app')
  const agents = join(sb.home, 'Library', 'LaunchAgents')
  const state = join(sb.root, 'launchd')
  for (const d of [app, agents, state, join(sb.agent, '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(sb.agent, '.claude', 'settings.json'), '{}')
  writeFileSync(join(app, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://relay.example.com\n')
  // The simulated helper exits after one poll. Skip the real wait.
  rmSync(join(sb.bin, 'sleep'), { force: true })
  writeFileSync(join(sb.bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  rmSync(join(sb.bin, 'launchctl'), { force: true })
  writeFileSync(
    join(sb.bin, 'launchctl'),
    `#!/bin/sh
echo "launchctl $*" >> "${sb.log}"
job="${state}/\${2##*/}"
case "$1" in
  print)
    [ -f "$job" ] || { echo "Could not find service" >&2; exit 113; }
    cat "$job"
    [ ! -f "$job.going" ] || rm -f "$job" "$job.going" ;;
  bootout)
    [ -f "${state}/stuck" ] && exit 5
    : > "$job.going"; exit 36 ;;
esac
`,
  )
  chmodSync(join(sb.bin, 'launchctl'), 0o755)
  return { ...sb, app, agents, state }
}

const xml = (s: string) => s.replaceAll('&', '&amp;')
const plistOf = (label: string, env: Record<string, string>) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<!-- Only paths live in this file. -->
<key>EnvironmentVariables</key><dict>${Object.entries(env)
  .map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`)
  .join('')}</dict>
<key>RunAtLoad</key><true/></dict></plist>
`
const plistPath = (w: World, label: string) => join(w.agents, `${label}.plist`)
const setPlist = (w: World, label: string, env: Record<string, string>) =>
  writeFileSync(plistPath(w, label), plistOf(label, env))
/** The job as `launchctl print` shows it. */
const load = (w: World, label: string, env: Record<string, string>) =>
  writeFileSync(
    join(w.state, label),
    `gui/501/${label} = {\n\tpath = ${plistPath(w, label)}\n\tstate = running\n\tinherited environment = {\n\t\tTALOS_APP_HOME => /elsewhere\n\t}\n\n\tenvironment = {\n${Object.entries(
      env,
    )
      .map(([k, v]) => `\t\t${k} => ${v}\n`)
      .join('')}\t\tXPC_SERVICE_NAME => ${label}\n\t}\n\n\tpid = 4242\n}\n`,
  )
const isLoaded = (w: World, label: string) => existsSync(join(w.state, label))
const helper = (w: World, home = w.app) => {
  setPlist(w, HELPER, { TALOS_APP_HOME: home, TALOS_SUPERVISE_APP: '1' })
  load(w, HELPER, { TALOS_APP_HOME: home, TALOS_SUPERVISE_APP: '1' })
}
const calls = (w: World) => readFileSync(w.log, 'utf8')
const changes = (w: World) =>
  calls(w)
    .split('\n')
    .filter((l) => l.startsWith('launchctl ') && !l.startsWith('launchctl print '))

/** The uninstaller, beside the file's other tests: each has a pretend home of its own. */
const sh = async (argv: string[], env: Record<string, string>) => {
  const r = await runAsync(argv, { env })
  return { code: r.code, out: r.all.replaceAll('\r', '') }
}
function uninstall(w: World, o: { answer?: string; env?: Record<string, string> } = {}) {
  return sh(
    [
      'python3',
      ...[join(KIT, 'scripts', 'fixtures', 'tty-run.py'), '--timeout', '90', '--send', o.answer ?? 'purge-app', '--'],
      ...['bash', join(KIT, 'uninstall.sh'), '--agent-dir', w.agent, '--purge-app'],
    ],
    { PATH: w.bin, HOME: w.home, PYTHONDONTWRITEBYTECODE: '1', ...o.env },
  )
}

describe.concurrent('kit/uninstall.sh --purge-app: login jobs', () => {
  it('purges app data and stops its helper without deleting Keychain items', async () => {
    const w = world()
    helper(w)
    writeFileSync(join(w.bin, 'security'), `#!/bin/sh\necho "security $*" >> "${w.log}"\nexit 44\n`)
    chmodSync(join(w.bin, 'security'), 0o755)
    const relay = { DATA_DIR: join(w.app, 'relay-local', 'data') }
    mkdirSync(relay.DATA_DIR, { recursive: true })
    setPlist(w, RELAY, relay)
    load(w, RELAY, relay)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(isLoaded(w, RELAY)).toBe(false)
    expect(existsSync(plistPath(w, RELAY))).toBe(false)
    expect(isLoaded(w, HELPER), r.out).toBe(false)
    expect(existsSync(plistPath(w, HELPER))).toBe(false)
    expect(existsSync(w.app)).toBe(false)
    expect(calls(w)).not.toContain('security')
  })

  it('declining the purge leaves data and the running helper alone', async () => {
    const w = world()
    helper(w)
    const r = await uninstall(w, { answer: 'no' })
    expect(r.code, r.out).toBe(1)
    expect(isLoaded(w, HELPER)).toBe(true)
    expect(existsSync(join(w.app, 'bridge.env'))).toBe(true)
  })

  it('keeps the data, the plist and the exit code honest when the helper will not stop', async () => {
    const w = world()
    helper(w)
    writeFileSync(join(w.home, '.config', 'talos', 'brand.json'), '{}')
    writeFileSync(join(w.state, 'stuck'), '')
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(existsSync(join(w.app, 'bridge.env'))).toBe(true)
    expect(existsSync(join(w.home, '.config', 'talos', 'brand.json'))).toBe(true)
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
  })

  it('leaves a helper that serves another Talos folder alone', async () => {
    const w = world()
    const other = join(w.home, 'ours unknown', 'second') // words the script uses for its own answers
    helper(w, other)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(isLoaded(w, HELPER)).toBe(true)
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(existsSync(w.app)).toBe(false)
  })
  it('refuses when it cannot tell whose helper it is', async () => {
    const w = world()
    writeFileSync(plistPath(w, HELPER), 'not a plist')
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(changes(w)).toEqual([])
    expect(existsSync(w.app)).toBe(true)
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
  })

  it('never touches a helper the owner made by hand: the data stays', async () => {
    const w = world()
    setPlist(w, STAND_IN, { TALOS_APP_HOME: w.app })
    load(w, STAND_IN, { TALOS_APP_HOME: w.app })
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(changes(w)).toEqual([])
    expect(existsSync(plistPath(w, STAND_IN))).toBe(true)
    expect(existsSync(w.app)).toBe(true)
  })

  it('a HOME that is not the user’s own never reaches the system launchctl', async () => {
    const w = world()
    helper(w)
    const real = join(w.root, 'real-home')
    mkdirSync(real)
    const r = await uninstall(w, {
      env: {
        CHRONOS_TEST_MODE: '1',
        CHRONOS_SYSTEM_LAUNCHCTL: join(w.bin, 'launchctl'),
        CHRONOS_REAL_HOME: real,
      },
    })
    expect(r.code, r.out).toBe(1)
    expect(calls(w)).not.toContain('launchctl')
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(existsSync(w.app)).toBe(true)
  })
})
