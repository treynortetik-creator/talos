// `talos-app supervise launchd`: the plist and install/status/off through a FAKE launchctl and a temp LaunchAgents folder.
// Nothing here runs the real launchctl or touches the real com.talos.supervise, com.talos.fleet-supervise or com.talos.relay-local.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownProgram } from '@talos-app/testkit'
import { desktopJsonPath } from '../../src/app-managed.ts'
import type { CliIO } from '../../src/cli-main.ts'
import { newStoredKey, readKeyPublic, writeKeyFile } from '../../src/keys.ts'
import { noteMovedAway } from '../../src/moved-away.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import {
  agentPath,
  cmdSuperviseLaunchd,
  plistBun,
  plistHome,
  STAND_IN_LABEL,
  SUPERVISE_LABEL,
  SUPERVISE_PLIST,
  type SuperviseLaunchdDeps,
  supervisePlist,
} from '../../src/supervisor/launchd.ts'
import { ASK_SCHEDULES_FILE } from '../../src/supervisor/launchd-off-all.ts'
import { REPO_DIR } from '../../src/version.ts'

const UID = 501
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Call = string[]
/** A launchctl that remembers which labels are loaded (and with which pid), the way `print` answers. */
function fakeLaunchctl(
  calls: Call[],
  loaded: Map<string, number | null>,
  o: { failBootout?: string; failBootstrap?: boolean } = {},
) {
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
      if (o.failBootstrap) return { code: 5, stdout: '', stderr: 'Input/output error' }
      const plist = readFileSync(String(args[2]), 'utf8')
      const l = /<string>(com\.talos\.[a-z-]+)<\/string>/.exec(plist)?.[1] ?? ''
      loaded.set(l, 4000 + loaded.size)
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

function setup(
  o: {
    checkout?: string
    home?: string
    appHome?: boolean
    failBootout?: string
    failBootstrap?: boolean
    lockStaysFor?: number
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'sup-launchd-'))
  dirs.push(root)
  const userHome = join(root, 'user')
  const unitDir = join(userHome, 'Library/LaunchAgents')
  const logDir = join(userHome, 'Library/Logs/Talos')
  const home = o.home ?? (o.appHome ? join(userHome, '.config', 'talos', 'app') : join(userHome, 'Talos-home'))
  const cli = o.checkout ?? join(userHome, 'Talos/apps/bridge/src/cli.ts')
  for (const p of [userHome, home, join(cli, '..')]) mkdirSync(p, { recursive: true })
  writeFileSync(cli, '')
  const calls: Call[] = []
  const loaded = new Map<string, number | null>()
  let clock = 0
  let lockLeft = o.lockStaysFor ?? 0
  const out: string[] = []
  const err: string[] = []
  const io: CliIO = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    prompt: async () => '',
    sleep: async (ms) => {
      clock += ms
      lockLeft = Math.max(0, lockLeft - ms)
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
    lockHeld: () => lockLeft > 0,
  }
  const env = { home, userHome } as never
  const run = (...a: string[]) => cmdSuperviseLaunchd(env, a, io, deps)
  /** The same shell and LaunchAgents folder, but pointed at another Talos home. */
  const runFor = (forHome: string, ...a: string[]) =>
    cmdSuperviseLaunchd({ home: forHome, userHome } as never, a, io, deps)
  const plistPath = join(unitDir, SUPERVISE_PLIST)
  /** A hand-made stand-in plist for a home, loaded or not. */
  const standIn = (forHome: string, isLoaded = true, extraEnv: Record<string, string> = {}) => {
    mkdirSync(unitDir, { recursive: true })
    const path = join(unitDir, `${STAND_IN_LABEL}.plist`)
    writeFileSync(
      path,
      `<plist><dict><key>Label</key><string>${STAND_IN_LABEL}</string><key>EnvironmentVariables</key><dict><key>TALOS_APP_HOME</key><string>${forHome}</string>${Object.entries(
        extraEnv,
      )
        .map(([k, v]) => `<key>${k}</key><string>${v}</string>`)
        .join('')}</dict></dict></plist>\n`,
    )
    if (isLoaded) loaded.set(STAND_IN_LABEL, 7777)
    return path
  }
  return {
    root,
    env: env as object,
    userHome,
    unitDir,
    logDir,
    home,
    cli,
    calls,
    loaded,
    out,
    err,
    run,
    runFor,
    plistPath,
    standIn,
    clock: () => clock,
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
  it('runs bun --no-env-file cli.ts supervise for the home, with RunAtLoad, KeepAlive SuccessfulExit false and a throttle', () => {
    const p = plist()
    expect(p).toContain(`<string>${SUPERVISE_LABEL}</string>`)
    expect(p).toMatch(
      /<array>\s*<string>\/opt\/homebrew\/bin\/bun<\/string>\s*<string>--no-env-file<\/string>\s*<string>\/nohome\/alex\/Talos\/apps\/bridge\/src\/cli\.ts<\/string>\s*<string>supervise<\/string>\s*<\/array>/,
    )
    expect(p).toMatch(/<key>TALOS_APP_HOME<\/key>\s*<string>\/nohome\/alex\/talos-home<\/string>/)
    expect(p).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(p).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/)
    expect(p).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/)
    expect(p).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/)
    expect(p).toContain('/nohome/alex/Library/Logs/Talos/supervise.out.log')
    expect(p).toContain('/nohome/alex/Library/Logs/Talos/supervise.err.log')
  })
  it('has the login shell bin folders on PATH: claude in ~/.local/bin, Homebrew, bun', () => {
    const path = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(plist())?.[1]?.split(':') ?? []
    expect(path).toContain('/nohome/alex/.local/bin')
    expect(path).toContain('/opt/homebrew/bin')
    expect(path).toContain('/nohome/alex/.bun/bin')
    expect(path).toContain('/usr/bin')
    expect(new Set(path).size).toBe(path.length)
  })
  it('carries no key, token or secret, and nothing from the process environment', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk' + '-ant-oat01-test-only-value'
    try {
      const p = plist()
      expect(p).not.toContain('sk' + '-ant-oat01-test-only-value')
      expect(p).not.toMatch(/TOKEN|SECRET|API_KEY|PASSWORD/i)
      const keys = [...p.matchAll(/<key>([A-Za-z_]+)<\/key>/g)].map((m) => m[1])
      expect(keys.filter((k) => /^[A-Z_]+$/.test(k ?? ''))).toEqual(['TALOS_APP_HOME', 'PATH'])
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
  })
})

describe('install', () => {
  it('writes the plist (mode 644) under LaunchAgents, makes the log folder and bootstraps it once', async () => {
    const s = setup()
    expect(await s.run('install')).toBe(0)
    const text = readFileSync(s.plistPath, 'utf8')
    expect(plistHome(text)).toBe(s.home)
    expect(text).toContain(`${s.logDir}/supervise.err.log`)
    expect(statSync(s.plistPath).mode & 0o777).toBe(0o644)
    expect(existsSync(s.logDir)).toBe(true)
    expect(ctl(s).filter((c) => c.startsWith('bootstrap'))).toEqual([`bootstrap gui/${UID} ${s.plistPath}`])
    expect(ctl(s).some((c) => c.startsWith('bootout'))).toBe(false)
  })
  it("#1388: the app's helper names the app for macOS; one already running without that is not restarted for it", async () => {
    const s = setup({ appHome: true })
    const key = /\n {2}<key>AssociatedBundleIdentifiers<\/key>\s*<string>app\.talos\.desktop<\/string>/
    expect(await s.run('install', '--app')).toBe(0)
    const text = readFileSync(s.plistPath, 'utf8')
    expect(text).toMatch(key)
    const before = text.replace(key, '')
    writeFileSync(s.plistPath, before)
    s.calls.length = 0
    expect(await s.run('install', '--app')).toBe(0)
    expect(ctl(s).filter((c) => /^(bootout|bootstrap|kickstart)/.test(c))).toEqual([])
    expect(readFileSync(s.plistPath, 'utf8')).toBe(before)
    s.loaded.clear()
    expect(await s.run('install', '--app')).toBe(0)
    expect(readFileSync(s.plistPath, 'utf8')).toBe(text)
    // with the bun inside the app, signed with it, a new helper starts that one; the running one is not restarted for it either
    const appBundle = join(s.userHome, 'Applications/Talos.app')
    const own = join(appBundle, 'Contents/Helpers/bun')
    mkdirSync(join(own, '..'), { recursive: true })
    ownProgram(own, `#!/bin/sh\necho ${Bun.version}\n`)
    Object.assign(s.env, { appBundle })
    expect(await s.run('install', '--app')).toBe(0)
    expect(readFileSync(s.plistPath, 'utf8')).toBe(text)
    s.loaded.clear()
    expect(await s.run('install', '--app')).toBe(0)
    expect(plistBun(readFileSync(s.plistPath, 'utf8'))).toEndWith(own) // by its real path
  })
  it('is idempotent: the same contents, loaded, means no bootout and no bootstrap', async () => {
    const s = setup()
    expect(await s.run('install')).toBe(0)
    s.calls.length = 0
    expect(await s.run('install')).toBe(0)
    expect(ctl(s).filter((c) => /^(bootout|bootstrap|kickstart)/.test(c))).toEqual([])
    expect(s.out.join('\n')).toContain('nothing changed')
  })
  it('changed contents (a new checkout): bootout, then write, then bootstrap', async () => {
    const s = setup()
    expect(await s.run('install')).toBe(0)
    const moved = join(s.userHome, 'Elsewhere/apps/bridge/src/cli.ts')
    mkdirSync(join(moved, '..'), { recursive: true })
    writeFileSync(moved, '')
    s.deps.cli = moved
    s.calls.length = 0
    expect(await s.run('install')).toBe(0)
    const c = ctl(s).filter((x) => /^(bootout|bootstrap)/.test(x))
    expect(c).toEqual([`bootout gui/${UID}/${SUPERVISE_LABEL}`, `bootstrap gui/${UID} ${s.plistPath}`])
    expect(readFileSync(s.plistPath, 'utf8')).toContain(moved)
  })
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
    expect(s.err.join('\n')).toContain('old definition is still loaded')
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
  it('a bootstrap that is refused says NOT loaded and the command that loads it', async () => {
    const s = setup({ failBootstrap: true })
    expect(await s.run('install')).toBe(1)
    expect(s.err.join('\n')).toMatch(/NOT loaded.*launchctl bootstrap gui\/501/s)
  })
  it('refuses a checkout inside Downloads, Desktop or Documents, and writes nothing', async () => {
    for (const dir of ['Downloads', 'Desktop', 'Documents']) {
      const s = setup()
      s.deps.cli = join(s.userHome, dir, 'Talos/apps/bridge/src/cli.ts')
      mkdirSync(join(s.deps.cli, '..'), { recursive: true })
      writeFileSync(s.deps.cli, '')
      expect(await s.run('install'), dir).toBe(1)
      expect(s.err.join('\n'), dir).toContain(join(s.userHome, dir))
      expect(existsSync(s.plistPath), dir).toBe(false)
      expect(s.calls, dir).toEqual([])
    }
  })
  it('refuses a Talos home inside one of them too, but not a folder that only starts with the same letters', async () => {
    const bad = setup()
    const inDocs = join(bad.userHome, 'Documents/talos-home')
    mkdirSync(inDocs, { recursive: true })
    expect(
      await cmdSuperviseLaunchd(
        { home: inDocs, userHome: bad.userHome } as never,
        ['install'],
        { out() {}, err() {}, prompt: async () => '', sleep: async () => {}, now: () => 0 },
        bad.deps,
      ),
    ).toBe(1)
    const ok = setup({ home: join(setup().userHome, 'x') })
    const near = join(ok.userHome, 'Documents-old/talos-home')
    mkdirSync(near, { recursive: true })
    expect(
      await cmdSuperviseLaunchd(
        { home: near, userHome: ok.userHome } as never,
        ['install'],
        { out() {}, err() {}, prompt: async () => '', sleep: async () => {}, now: () => 0 },
        ok.deps,
      ),
    ).toBe(0)
  })
})

describe('the hand-made com.talos.fleet-supervise', () => {
  it('is removed (booted out, plist deleted) when it serves the SAME home, before ours is started', async () => {
    const s = setup()
    const path = s.standIn(s.home)
    expect(await s.run('install')).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(s.loaded.has(STAND_IN_LABEL)).toBe(false)
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(true)
    const c = ctl(s)
    expect(c.indexOf(`bootout gui/${UID}/${STAND_IN_LABEL}`)).toBeGreaterThanOrEqual(0)
    expect(c.indexOf(`bootout gui/${UID}/${STAND_IN_LABEL}`)).toBeLessThan(
      c.findIndex((x) => x.startsWith('bootstrap')),
    )
  })
  it('is left running, with its plist, when it serves ANOTHER home', async () => {
    const s = setup()
    const path = s.standIn(join(s.userHome, 'fleet-home'))
    expect(await s.run('install')).toBe(0)
    expect(existsSync(path)).toBe(true)
    expect(s.loaded.has(STAND_IN_LABEL)).toBe(true)
    expect(ctl(s).some((c) => c.includes(`bootout gui/${UID}/${STAND_IN_LABEL}`))).toBe(false)
    expect(s.out.join('\n')).toContain('Left com.talos.fleet-supervise alone')
  })
})

describe('status', () => {
  it('says not installed, then running with its pid and the home it serves', async () => {
    const s = setup()
    expect(await s.run('status')).toBe(1)
    expect(s.out.join('\n')).toContain('background helper: not installed')
    s.out.length = 0
    await s.run('install')
    expect(await s.run('status')).toBe(0)
    expect(s.out.join('\n')).toMatch(/background helper: running, pid \d+/)
    expect(s.out.join('\n')).toContain(`home it serves: ${s.home}`)
  })
  it('says installed but not loaded when the plist is there and launchd does not have it', async () => {
    const s = setup()
    await s.run('install')
    s.loaded.clear()
    expect(await s.run('status')).toBe(1)
    expect(s.out.join('\n')).toContain('installed but not loaded')
  })
})

describe('off', () => {
  it('boots it out and removes the plist; a second off does nothing and still succeeds; the stand-in stays', async () => {
    const s = setup()
    await s.run('install')
    const other = s.standIn('/nohome/alex/fleet-home')
    expect(await s.run('off')).toBe(0)
    expect(existsSync(s.plistPath)).toBe(false)
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(false)
    expect(s.loaded.has(STAND_IN_LABEL)).toBe(true)
    expect(existsSync(other)).toBe(true)
    s.calls.length = 0
    expect(await s.run('off')).toBe(0)
    expect(ctl(s).some((c) => c.startsWith('bootout'))).toBe(false)
  })
  it('says it is off only once launchd has let it go', async () => {
    const s = setup()
    await s.run('install')
    const inner = s.deps.launchctl as NonNullable<typeof s.deps.launchctl>
    let goneAt = Number.POSITIVE_INFINITY
    s.deps.launchctl = async (a) => {
      if (a[0] === 'bootout') goneAt = s.clock() + 2000
      if (s.clock() >= goneAt) s.loaded.delete(SUPERVISE_LABEL)
      return a[0] === 'bootout' ? { code: 36, stdout: '', stderr: '' } : inner(a)
    }
    expect([await s.run('off'), s.loaded.has(SUPERVISE_LABEL)]).toEqual([0, false])
  })
  it('a failed bootout keeps the plist and says so', async () => {
    const s = setup({ failBootout: SUPERVISE_LABEL })
    await s.run('install')
    expect(await s.run('off')).toBe(1)
    expect(existsSync(s.plistPath)).toBe(true)
    expect(s.err.join('\n')).toContain('left as it is')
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
    s.err.length = 0
    expect(await s.runFor(other, 'install')).toBe(1)
    expect(s.err.join('\n')).toContain(`the background helper serves ${s.home}`)
    expect(s.err.join('\n')).toContain('--replace')
    expect(readFileSync(s.plistPath, 'utf8')).toBe(before)
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(true)
    expect(ctl(s).some((c) => c.startsWith('bootout') || c.startsWith('bootstrap'))).toBe(false)
  })
  it('--replace moves it: A is booted out, B is written and bootstrapped', async () => {
    const s = setup()
    const other = join(s.userHome, 'Talos-other')
    mkdirSync(other, { recursive: true })
    await s.run('install')
    s.calls.length = 0
    expect(await s.runFor(other, 'install', '--replace')).toBe(0)
    expect(plistHome(readFileSync(s.plistPath, 'utf8'))).toBe(other)
    const c = ctl(s)
    expect(c.findIndex((x) => x.startsWith('bootout'))).toBeGreaterThanOrEqual(0)
    expect(c.findIndex((x) => x.startsWith('bootout'))).toBeLessThan(c.findIndex((x) => x.startsWith('bootstrap')))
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
    const e = s.err.join('\n')
    expect(e).toContain(s.home)
    expect(e).toContain(join(s.userHome, '.config', 'talos', 'app'))
    expect(e).toContain('Mac app')
    expect(existsSync(s.plistPath)).toBe(false)
    expect(s.calls).toEqual([])
  })
  it('installs for the app’s own home, and for the one desktop.json names', async () => {
    const a = setup({ appHome: true })
    desktopWith(a)
    expect(await a.run('install', '--app')).toBe(0)
    expect(a.loaded.has(SUPERVISE_LABEL)).toBe(true)
    const b = setup()
    desktopWith(b, { TALOS_APP_HOME: b.home })
    expect(await b.run('install', '--app')).toBe(0)
  })
})

describe('R1-4: loaded with no process while nobody holds the lock', () => {
  it('install kicks it (launchctl kickstart); with the lock held it does not', async () => {
    const s = setup()
    await s.run('install')
    s.loaded.set(SUPERVISE_LABEL, null)
    s.calls.length = 0
    expect(await s.run('install')).toBe(0)
    expect(ctl(s)).toContain(`kickstart gui/${UID}/${SUPERVISE_LABEL}`)
    expect(s.loaded.get(SUPERVISE_LABEL)).not.toBeNull()
    const t = setup({ lockStaysFor: 60_000 })
    await t.run('install')
    t.loaded.set(SUPERVISE_LABEL, null)
    t.calls.length = 0
    await t.run('install')
    expect(ctl(t).some((c) => c.startsWith('kickstart'))).toBe(false)
  })
  it('#1277: a kickstart that starts nothing says so (stderr and supervisor.log) and fails, never a silent success', async () => {
    const s = setup()
    await s.run('install')
    s.loaded.set(SUPERVISE_LABEL, null)
    // launchd accepts the kickstart (exit 0) but no process ever appears
    const inner = s.deps.launchctl as NonNullable<SuperviseLaunchdDeps['launchctl']>
    s.deps.launchctl = async (a) => (a[0] === 'kickstart' ? { code: 0, stdout: '', stderr: '' } : inner(a))
    s.err.length = 0
    expect(await s.run('install')).toBe(1)
    expect(s.err.join('\n')).toContain('did not start')
    const log = readFileSync(join(s.home, 'supervisor.log'), 'utf8')
    expect(log).toContain('kickstart_no_start')
  })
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
  const mutating = (s: ReturnType<typeof setup>) => ctl(s).filter((c) => /^(bootout|bootstrap|kickstart)/.test(c))
  const OTHER = '/nohome/alex/Library/LaunchAgents/com.talos.supervise.plist'
  it('#1277: an install from another HOME (a scratch one) never boots out or kicks a job loaded from a different plist', async () => {
    const s = setup()
    await s.run('install')
    loadedFrom(s, () => OTHER, '/nohome/alex') // the real user is somebody else: this caller is a scratch home
    s.calls.length = 0
    s.err.length = 0
    expect(await s.run('install')).toBe(1)
    expect(mutating(s)).toEqual([])
    expect(s.err.join('\n')).toContain('another LaunchAgent file')
    expect(s.err.join('\n')).toContain(OTHER)
  })
  it('#1277: the owner’s own install (its plist is the REAL user’s) takes the label back from a scratch plist, present or deleted', async () => {
    for (const scratch of [true, false]) {
      const s = setup()
      await s.run('install') // writes the plist the owner would use, and loads it
      const gone = join(s.root, 'scratch/Library/LaunchAgents/com.talos.supervise.plist')
      if (scratch) {
        mkdirSync(join(gone, '..'), { recursive: true })
        writeFileSync(gone, '<plist/>')
      }
      loadedFrom(s, () => gone, s.userHome) // this caller IS the real user
      s.loaded.set(SUPERVISE_LABEL, null) // the scratch job has no process
      s.calls.length = 0
      expect(await s.run('install')).toBe(0)
      const c = ctl(s)
      expect(c).toContain(`bootout gui/${UID}/${SUPERVISE_LABEL}`)
      expect(c.some((x) => x.startsWith('bootstrap'))).toBe(true)
      expect(s.loaded.get(SUPERVISE_LABEL)).not.toBeNull()
    }
  })
  it('#1277 R1-3: off from another HOME never boots out a job loaded from a different plist; the real user’s off may', async () => {
    const s = setup()
    await s.run('install')
    loadedFrom(s, () => OTHER, '/nohome/alex')
    s.calls.length = 0
    s.err.length = 0
    expect(await s.run('off')).toBe(1)
    expect(ctl(s).some((c) => c.startsWith('bootout'))).toBe(false)
    expect(existsSync(s.plistPath)).toBe(true)
    expect(s.err.join('\n')).toContain('another LaunchAgent file')
    const t = setup()
    await t.run('install')
    loadedFrom(t, () => OTHER, t.userHome)
    t.calls.length = 0
    expect(await t.run('off')).toBe(0)
    expect(ctl(t).some((c) => c.startsWith('bootout'))).toBe(true)
  })
})

describe('R1-5: what off really stops', () => {
  const appWorld = (runtime: unknown) => {
    const s = setup({ appHome: true })
    mkdirSync(join(desktopJsonPath(s.userHome), '..'), { recursive: true })
    writeFileSync(desktopJsonPath(s.userHome), JSON.stringify({ main: { runtime } }))
    writeFileSync(join(s.home, 'supervisor.json'), JSON.stringify({ agent_dir: s.home }))
    return s
  }
  const onMac = async <T>(f: () => Promise<T>): Promise<T> => {
    const was = superviseHost.platform
    superviseHost.platform = 'darwin'
    try {
      return await f()
    } finally {
      superviseHost.platform = was
    }
  }
  it('runtime sdk on the app’s home: the SDK Main and the SDK threads stop with it; a tmux Main keeps running', async () => {
    const s = appWorld('sdk')
    await onMac(() => s.run('install'))
    s.out.length = 0
    expect(await onMac(() => s.run('off'))).toBe(0)
    const o = s.out.join('\n')
    expect(o).toContain('SDK Main and the SDK threads stop with it')
    expect(o).toContain('a Main in tmux keeps running')
    expect(o).not.toContain('Main and the thread sessions are not stopped')
  })
})

describe('R2-1: the app’s helper follows the app’s home', () => {
  const appHomeIs = (s: ReturnType<typeof setup>, home: string) => {
    mkdirSync(join(desktopJsonPath(s.userHome), '..'), { recursive: true })
    writeFileSync(desktopJsonPath(s.userHome), JSON.stringify({ env: { TALOS_APP_HOME: home } }))
  }
  const second = (s: ReturnType<typeof setup>) => {
    const b = join(s.userHome, 'Talos-moved')
    mkdirSync(b, { recursive: true })
    return b
  }
  it('install --app over a stale marked helper moves it: bootout, then write, then bootstrap, now serving the new home', async () => {
    const s = setup()
    const b = second(s)
    appHomeIs(s, s.home)
    expect(await s.run('install', '--app')).toBe(0)
    appHomeIs(s, b) // the owner moves the app's home
    s.calls.length = 0
    expect(await s.runFor(b, 'install', '--app')).toBe(0)
    expect(plistHome(readFileSync(s.plistPath, 'utf8'))).toBe(b)
    const c = ctl(s)
    const out = c.findIndex((x) => x.startsWith('bootout'))
    expect(out).toBeGreaterThanOrEqual(0)
    expect(out).toBeLessThan(c.findIndex((x) => x.startsWith('bootstrap')))
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(true)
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
    s.err.length = 0
    expect(await s.run('install', '--app')).toBe(0)
    expect(s.err).toEqual([])
    const c = ctl(s)
    expect(c.findIndex((x) => x.startsWith('bootout'))).toBeGreaterThanOrEqual(0)
    expect(c.findIndex((x) => x.startsWith('bootout'))).toBeLessThan(c.findIndex((x) => x.startsWith('bootstrap')))
    expect(plistHome(readFileSync(s.plistPath, 'utf8'))).toBe(s.home)
    const kept = aside(s)
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(copyDir(s), kept[0] ?? ''), 'utf8')).toBe(old)
    expect(s.loaded.has(SUPERVISE_LABEL)).toBe(true)
  })
  it('a plain install, no --app, still refuses the old-kit helper', async () => {
    const s = setup()
    const old = oldKit(s)
    s.calls.length = 0
    s.err.length = 0
    expect(await s.run('install')).toBe(1)
    expect(s.err.join('\n')).toContain('another Talos home')
    expect(readFileSync(s.plistPath, 'utf8')).toBe(old)
    expect(ctl(s).some((x) => x.startsWith('bootout') || x.startsWith('bootstrap'))).toBe(false)
  })

  it('--app leaves a helper alone when its cli is this checkout’s and its home exists and is someone else’s', async () => {
    const s = setup()
    const b = join(s.userHome, 'Talos-other')
    mkdirSync(b, { recursive: true })
    appHomeIs(s, s.home)
    const old = oldKit(s, { cli: s.cli, home: b })
    s.calls.length = 0
    expect(await s.run('install', '--app')).toBe(1)
    expect(readFileSync(s.plistPath, 'utf8')).toBe(old)
    expect(ctl(s).some((x) => x.startsWith('bootout') || x.startsWith('bootstrap'))).toBe(false)
    expect(aside(s)).toEqual([])
  })
  it('R1-2a: no mark and another checkout’s cli is replaced by --app even when its home exists', async () => {
    const s = setup()
    const b = join(s.userHome, 'Talos-other')
    mkdirSync(b, { recursive: true })
    appHomeIs(s, s.home)
    oldKit(s, { home: b })
    s.calls.length = 0
    expect(await s.run('install', '--app')).toBe(0)
    expect(plistHome(readFileSync(s.plistPath, 'utf8'))).toBe(s.home)
    expect(aside(s)).toHaveLength(1)
  })
  it('R1-2c: when the old helper will not go in time, its copy exists with the old text', async () => {
    const s = setup({ lockStaysFor: 10 * 60_000 })
    appHomeIs(s, s.home)
    const old = oldKit(s)
    expect(await s.run('install', '--app')).toBe(1)
    expect(s.err.join('\n')).toContain('still stopping')
    const kept = aside(s)
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(copyDir(s), kept[0] ?? ''), 'utf8')).toBe(old)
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
    const other = mkdtempSync(join(tmpdir(), 'sup-launchd-real-'))
    dirs.push(other)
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
    expect(s.err.join('\n')).toContain('the scheduler could not be stopped')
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
