// `talos-app supervise launchd`: the plist and install/status/off through a FAKE launchctl and a temp LaunchAgents folder.
// Nothing here runs the real launchctl or touches the real com.talos.supervise, com.talos.fleet-supervise or com.talos.relay-local.
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { desktopJsonPath } from '../../src/app-managed.ts'
import type { CliIO } from '../../src/cli-main.ts'
import { newStoredKey, readKeyPublic, writeKeyFile } from '../../src/keys.ts'
import { noteMovedAway } from '../../src/moved-away.ts'
import {
  agentPath,
  cmdSuperviseLaunchd,
  plistHome,
  SUPERVISE_LABEL,
  SUPERVISE_PLIST,
  type SuperviseLaunchdDeps,
  supervisePlist,
} from '../../src/supervisor/launchd.ts'
import { ASK_SCHEDULES_FILE } from '../../src/supervisor/launchd-off-all.ts'
import { REPO_DIR } from '../../src/version.ts'
import { testTempDir } from '../temp-dirs.ts'

const UID = 501

type Call = string[]
/** A launchctl that remembers which labels are loaded (and with which pid), the way `print` answers. */
function fakeLaunchctl(calls: Call[], loaded: Map<string, number | null>, o: { failBootout?: string } = {}) {
  return async (args: readonly string[]) => {
    calls.push([...args])
    const label = (args[1] ?? '').split('/').at(-1) ?? ''
    if (args[0] === 'print')
      return loaded.has(label)
        ? {
            code: 0,
            // a null pid is a loaded agent with no process: launchd prints no `pid =` line then
            stdout: `${label} = {\n\tstate = ${loaded.get(label) === null ? 'not running' : 'running'}\n${loaded.get(label) === null ? '' : `\tpid = ${loaded.get(label)}\n`}}\n`,
            stderr: '',
          }
        : { code: 113, stdout: '', stderr: 'Could not find service' }
    if (args[0] === 'bootout') {
      if (o.failBootout === label) return { code: 5, stdout: '', stderr: 'Input/output error' }
      loaded.delete(label)
    }
    if (args[0] === 'kickstart') {
      if (!loaded.has(label)) return { code: 113, stdout: '', stderr: 'Could not find service' }
      if (loaded.get(label) === null) loaded.set(label, 5000 + loaded.size)
    }
    if (args[0] === 'bootstrap') {
      const plist = readFileSync(String(args[2]), 'utf8')
      const l = /<string>(com\.talos\.[a-z-]+)<\/string>/.exec(plist)?.[1] ?? ''
      loaded.set(l, 4000 + loaded.size)
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

function setup(o: { appHome?: boolean; failBootout?: string } = {}) {
  const root = testTempDir('sup-launchd-')
  const userHome = join(root, 'user')
  const unitDir = join(userHome, 'Library/LaunchAgents')
  const logDir = join(userHome, 'Library/Logs/Talos')
  const home = o.appHome ? join(userHome, '.config', 'talos', 'app') : join(userHome, 'Talos-home')
  const cli = join(userHome, 'Talos/apps/bridge/src/cli.ts')
  for (const p of [userHome, home, join(cli, '..')]) mkdirSync(p, { recursive: true })
  writeFileSync(cli, '')
  const calls: Call[] = []
  const loaded = new Map<string, number | null>()
  let clock = 0
  const io: CliIO = {
    out: () => {},
    err: () => {},
    prompt: async () => '',
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
  }
  const deps: SuperviseLaunchdDeps = {
    platform: 'darwin',
    launchctl: fakeLaunchctl(calls, loaded, o),
    uid: UID,
    userHome,
    unitDir,
    logDir,
    bun: '/opt/homebrew/bin/bun',
    cli,
    lockHeld: () => false,
  }
  const env = { home, userHome } as never
  const run = (...a: string[]) => cmdSuperviseLaunchd(env, a, io, deps)
  /** The same shell and LaunchAgents folder, but pointed at another Talos home. */
  const runFor = (forHome: string, ...a: string[]) =>
    cmdSuperviseLaunchd({ home: forHome, userHome } as never, a, io, deps)
  const plistPath = join(unitDir, SUPERVISE_PLIST)
  return {
    root,
    userHome,
    unitDir,
    logDir,
    home,
    cli,
    calls,
    loaded,
    run,
    runFor,
    plistPath,
    deps,
  }
}

const ctl = (s: ReturnType<typeof setup>) => s.calls.map((c) => c.join(' '))

describe('the plist', () => {
  const plist = () =>
    supervisePlist({
      bun: '/opt/homebrew/bin/bun',
      cli: '/nohome/alex/Talos/apps/bridge/src/cli.ts',
      home: '/nohome/alex/talos-home',
      path: agentPath('/nohome/alex', '/opt/homebrew/bin/bun'),
      logDir: '/nohome/alex/Library/Logs/Talos',
    })
  it('runs bun --no-env-file cli.ts supervise for the home, with RunAtLoad, KeepAlive SuccessfulExit false', () => {
    const p = plist()
    expect(p).toContain(`<string>${SUPERVISE_LABEL}</string>`)
    expect(p).toMatch(
      /<array>\s*<string>\/opt\/homebrew\/bin\/bun<\/string>\s*<string>--no-env-file<\/string>\s*<string>\/nohome\/alex\/Talos\/apps\/bridge\/src\/cli\.ts<\/string>\s*<string>supervise<\/string>\s*<\/array>/,
    )
    expect(p).toMatch(/<key>TALOS_APP_HOME<\/key>\s*<string>\/nohome\/alex\/talos-home<\/string>/)
    expect(p).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(p).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/)
    expect(p).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/)
  })
  it('carries no key, token or secret, and nothing from the process environment', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk' + '-ant-oat01-test-only-value'
    try {
      const p = plist()
      expect(p).not.toContain('sk' + '-ant-oat01-test-only-value')
      expect(p).not.toMatch(/TOKEN|SECRET|API_KEY|PASSWORD/i)
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
  })
})

describe('install', () => {
  it('a failed bootout leaves the old plist and says so (nothing half-replaced)', async () => {
    const s = setup({ failBootout: SUPERVISE_LABEL })
    expect(await s.run('install')).toBe(0)
    const before = readFileSync(s.plistPath, 'utf8')
    const moved = join(s.userHome, 'Elsewhere/cli.ts')
    mkdirSync(join(moved, '..'), { recursive: true })
    writeFileSync(moved, '')
    s.deps.cli = moved
    expect(await s.run('install')).toBe(1)
    expect(readFileSync(s.plistPath, 'utf8')).toBe(before)
  })
  it('waits for the old supervisor to release the lock before it bootstraps the new one', async () => {
    const s = setup()
    expect(await s.run('install')).toBe(0)
    const moved = join(s.userHome, 'Elsewhere/cli.ts')
    mkdirSync(join(moved, '..'), { recursive: true })
    writeFileSync(moved, '')
    s.deps.cli = moved
    // a lock that is held for 4 s after the bootout; a second copy started earlier would exit 0 and stay down
    let held = 0
    s.deps.lockHeld = () => held > 0
    const inner = s.deps.launchctl as NonNullable<typeof s.deps.launchctl>
    s.deps.launchctl = async (a) => {
      if (a[0] === 'bootout') held = 4
      if (a[0] === 'bootstrap') expect(held).toBe(0)
      return inner(a)
    }
    const io = {
      out: () => {},
      err: () => {},
      prompt: async () => '',
      now: () => 0,
      sleep: async () => {
        held = Math.max(0, held - 1)
      },
    }
    expect(await cmdSuperviseLaunchd({ home: s.home, userHome: s.userHome } as never, ['install'], io, s.deps)).toBe(0)
  })
  it('a home in Documents cannot be installed, but a sibling with a similar name can', async () => {
    const s = setup()
    for (const [folder, code] of [
      ['Documents', 1],
      ['Documents-old', 0],
    ] as const) {
      const path = join(s.userHome, folder, 'talos-home')
      mkdirSync(path, { recursive: true })
      expect(await s.runFor(path, 'install')).toBe(code)
    }
  })
})

it('the agent moved to another Mac: nothing sets the helper up again, and a server on this Mac stays on; with a new key all is as before', async () => {
  const s = setup()
  const key = async () => writeKeyFile(join(s.home, 'bridge.key'), await newStoredKey())
  await key()
  expect(await s.run('install')).toBe(0)
  const relay = join(s.unitDir, 'com.talos.relay-local.plist')
  writeFileSync(relay, `<string>${join(s.home, 'relay-local/data')}</string>`)
  noteMovedAway(s.home, { key_id: readKeyPublic(join(s.home, 'bridge.key'))?.keyId ?? '' })
  // Talos's scheduler, its timer out by now: "off" is said only when no schedule runs any more
  const chronos = join(s.userHome, '.config/chronos')
  for (const d of [chronos, join(s.userHome, '.config/talos')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(chronos, 'config.json'), '{}')
  writeFileSync(join(s.userHome, '.config/talos/chronos-dir'), join(REPO_DIR, 'apps/chronos'))
  const said = ['STILL RUNNING claim-daily', 'NOTHING RUNS']
  s.deps.offAll = { raw: {}, endRuns: async (_, e) => (e.HOME === s.userHome ? (said.shift() ?? null) : null) }
  expect(await s.run('off', '--all', '--moved')).toBe(1)
  expect(await s.run('off', '--all', '--moved')).toBe(0)
  expect([existsSync(relay), s.loaded.has(SUPERVISE_LABEL), await s.run('install')]).toEqual([true, false, 1])
  await key()
  expect(await s.run('install')).toBe(0)
})

describe('R1-1: one label, two homes', () => {
  it('an install for home B over a helper that serves home A refuses, names A and --replace, and A keeps running', async () => {
    const s = setup()
    const other = join(s.userHome, 'Talos-other')
    mkdirSync(other, { recursive: true })
    expect(await s.run('install')).toBe(0)
    const before = readFileSync(s.plistPath, 'utf8')
    s.calls.length = 0
    expect(await s.runFor(other, 'install')).toBe(1)
    expect(readFileSync(s.plistPath, 'utf8')).toBe(before)
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(true)
    expect(ctl(s).some((c) => c.startsWith('bootout') || c.startsWith('bootstrap'))).toBe(false)
  })
})

describe('R1-2: install --app', () => {
  const desktopWith = (s: ReturnType<typeof setup>, env?: Record<string, string>) => {
    mkdirSync(join(desktopJsonPath(s.userHome), '..'), { recursive: true })
    writeFileSync(desktopJsonPath(s.userHome), JSON.stringify(env ? { env } : {}))
  }
  it('refuses a home that is not the app’s, says which two homes differ, and writes and runs nothing', async () => {
    const s = setup() // ~/Talos-home, but the app's home is ~/.config/talos/app
    desktopWith(s)
    expect(await s.run('install', '--app')).toBe(1)
    expect(existsSync(s.plistPath)).toBe(false)
    expect(s.calls).toEqual([])
  })
})

describe('R1-4: loaded with no process while nobody holds the lock', () => {
  /** The label shows as loaded from `from` (what `launchctl print` says in its `path =` line), as the fake's own bootstrap would not. */
  function loadedFrom(s: ReturnType<typeof setup>, from: () => string, realHome: string) {
    const inner = s.deps.launchctl as NonNullable<SuperviseLaunchdDeps['launchctl']>
    s.deps.realHome = realHome
    s.deps.launchctl = async (a) => {
      const r = await inner(a)
      if (a[0] === 'bootstrap') from = () => String(a[2])
      return a[0] === 'print' && r.code === 0 ? { ...r, stdout: r.stdout.replace('}', `\tpath = ${from()}\n}`) } : r
    }
  }
  const OTHER = '/nohome/alex/Library/LaunchAgents/com.talos.supervise.plist'
  it('#1277 R1-3: off from another HOME never boots out a job loaded from a different plist; the real user’s off may', async () => {
    const s = setup()
    await s.run('install')
    loadedFrom(s, () => OTHER, '/nohome/alex')
    s.calls.length = 0
    expect(await s.run('off')).toBe(1)
    expect(ctl(s).some((c) => c.startsWith('bootout'))).toBe(false)
    expect(existsSync(s.plistPath)).toBe(true)
    const t = setup()
    await t.run('install')
    loadedFrom(t, () => OTHER, t.userHome)
    t.calls.length = 0
    expect(await t.run('off')).toBe(0)
    expect(ctl(t).some((c) => c.startsWith('bootout'))).toBe(true)
  })
})

describe('#1393: an old kit’s helper does not block the app’s install', () => {
  const appHomeIs = (s: ReturnType<typeof setup>, home: string) => {
    mkdirSync(join(desktopJsonPath(s.userHome), '..'), { recursive: true })
    writeFileSync(desktopJsonPath(s.userHome), JSON.stringify({ env: { TALOS_APP_HOME: home } }))
  }
  /** What an old kit left behind: loaded, no mark, another checkout's cli, a home that is gone. */
  const oldKit = (s: ReturnType<typeof setup>, o: { cli?: string; home?: string } = {}) => {
    const gone = o.home ?? join(s.userHome, 'old-kit-home-gone')
    const cli = o.cli ?? join(s.userHome, 'talos-src/apps/bridge/src/cli.ts')
    mkdirSync(s.unitDir, { recursive: true })
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${SUPERVISE_LABEL}</string><key>ProgramArguments</key><array><string>/nohome/alex/.bun/bin/bun</string><string>${cli}</string><string>supervise</string></array><key>EnvironmentVariables</key><dict><key>TALOS_APP_HOME</key><string>${gone}</string></dict><key>KeepAlive</key><true/></dict></plist>\n`
    writeFileSync(s.plistPath, text)
    s.loaded.set(SUPERVISE_LABEL, 6001)
    return text
  }
  const copyDir = (s: ReturnType<typeof setup>) => join(s.logDir, 'old-helpers')
  const aside = (s: ReturnType<typeof setup>) => (existsSync(copyDir(s)) ? readdirSync(copyDir(s)) : [])
  it('--app boots out an old-kit helper, sets its plist aside and installs ours', async () => {
    const s = setup()
    appHomeIs(s, s.home)
    const old = oldKit(s)
    s.calls.length = 0
    expect(await s.run('install', '--app')).toBe(0)
    const c = ctl(s)
    expect(c.findIndex((x) => x.startsWith('bootout'))).toBeGreaterThanOrEqual(0)
    expect(c.findIndex((x) => x.startsWith('bootout'))).toBeLessThan(c.findIndex((x) => x.startsWith('bootstrap')))
    expect(plistHome(readFileSync(s.plistPath, 'utf8'))).toBe(s.home)
    const kept = aside(s)
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(copyDir(s), kept[0] ?? ''), 'utf8')).toBe(old)
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(true)
  })
  it('R1-4: a home on an unmounted volume is not gone: a helper with this checkout’s cli is left alone', async () => {
    const s = setup()
    const volumes = join(s.root, 'Volumes')
    mkdirSync(volumes, { recursive: true })
    s.deps.volumesRoot = volumes
    appHomeIs(s, s.home)
    const old = oldKit(s, { cli: s.cli, home: join(volumes, 'Away', 'Talos') })
    s.calls.length = 0
    expect(await s.run('install', '--app')).toBe(1)
    expect(readFileSync(s.plistPath, 'utf8')).toBe(old)
    expect(ctl(s).some((x) => x.startsWith('bootout') || x.startsWith('bootstrap'))).toBe(false)
    expect(aside(s)).toEqual([])
  })
})

// The #2077 class (the home guard): with the real launchctl, a HOME that is not the passwd user's own changes nothing. The stand-in
// for the real tool (realLaunchctl) sits behind the same guard, so a regression turns these red without running launchctl.
describe('the real launchctl and a home that is not your own', () => {
  const realSetup = (own: boolean) => {
    const s = setup()
    const calls: Call[] = []
    const other = testTempDir('sup-launchd-real-')
    const deps: SuperviseLaunchdDeps = {
      ...s.deps,
      launchctl: undefined,
      realLaunchctl: fakeLaunchctl(calls, new Map()),
      realHome: own ? String(s.deps.userHome) : other,
    }
    const out: string[] = []
    const err: string[] = []
    const io: CliIO = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => '',
      sleep: async () => {},
      now: () => 0,
    }
    const run = (...a: string[]) =>
      cmdSuperviseLaunchd({ home: s.home, userHome: s.deps.userHome } as never, a, io, deps)
    return { calls, err, out, run }
  }
  it('install and off are refused before any launchctl call', async () => {
    for (const sub of ['install', 'off']) {
      const r = realSetup(false)
      expect(await r.run(sub)).toBe(1)
      expect(r.calls).toEqual([])
      expect(r.err.join('\n')).toContain('not your own')
    }
  })
})

describe('off --all (Remove Talos from this Mac)', () => {
  it("takes the helper, Talos's scheduler and this home's relay out of the login items and deletes nothing else; what stays on is no success", async () => {
    const s = setup({ appHome: true })
    expect(await s.run('install', '--app')).toBe(0)
    const talos = join(s.userHome, '.config/talos')
    const scheduler = join(s.userHome, '.local/share/chronos')
    const clone = join(s.userHome, 'Talos')
    const tick = join(s.unitDir, 'io.github.chronos.tick.plist')
    const relay = join(s.unitDir, 'com.talos.relay-local.plist')
    const jobs = join(s.userHome, '.config/chronos/jobs.json')
    for (const d of [scheduler, join(clone, 'apps/chronos'), join(clone, 'kit'), join(jobs, '..')])
      mkdirSync(d, { recursive: true })
    writeFileSync(join(clone, 'kit/install.sh'), '')
    writeFileSync(join(talos, 'chronos-dir'), join(clone, 'apps/chronos'))
    writeFileSync(jobs, '[{"id":"daily","enabled":true}]')
    writeFileSync(join(jobs, '../config.json'), '{}')
    const removed = join(s.userHome, '.chronos/timer-removed')
    mkdirSync(join(removed, '..'))
    writeFileSync(tick, `<string>${scheduler}/bin/chronos-tick.sh</string>`)
    writeFileSync(relay, `<string>${join(s.home, 'relay-local/data')}</string>`)
    s.loaded.set('io.github.chronos.tick', 1)
    const done: string[] = []
    s.deps.offAll = {
      raw: {},
      uninstallScheduler: async (script) => done.push(script.split('/').slice(-3).join('/')),
      endRuns: async (_, _env, why) => (why === 'removed' ? 'NOTHING RUNS' : null),
      relayOff: async () => {
        rmSync(relay)
        return 0
      },
    }
    expect(await s.run('off', '--all')).toBe(1)
    s.deps.offAll.uninstallScheduler = async () => {
      rmSync(tick)
      writeFileSync(removed, '')
      s.loaded.delete('io.github.chronos.tick')
    }
    expect(await s.run('off', '--all')).toBe(0)
    expect(done).toEqual(['apps/chronos/uninstall.sh'])
    expect(readdirSync(s.unitDir)).toEqual([])
    expect(s.loaded.size).toBe(0)
    expect([s.home, jobs, scheduler, removed, join(s.home, ASK_SCHEDULES_FILE)].every((p) => existsSync(p))).toBe(true)
    // a scheduler of the owner's own is not touched
    writeFileSync(tick, '<string>/elsewhere/bin/chronos-tick.sh</string>')
    done.length = 0
    s.deps.offAll.uninstallScheduler = async (script) => done.push(script)
    expect(await s.run('off', '--all')).toBe(0)
    expect(done).toEqual([])
  })
})
