// The Mac host of the SDK runner (src/supervisor/sdk-mac-host.ts, src/sdk-thread/host-gate.ts): the app's files are read, and a session
// starts only when the seal is fresh and the app's per-folder sandbox block is there, for this folder, and agrees with config.json.
// No real claude, no network: the fake SDK query.
import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { goneFolder } from '../../src/sdk-thread/folder-gone.ts'
import {
  APP_AWAY,
  CACHE_ENV,
  checkProfileEnv,
  folderHash,
  macGate,
  profileFile,
  settingsFileFor,
  WAITING,
} from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { macAppHome } from '../../src/supervisor/main-config.ts'
import {
  buildMacSdkHost,
  LOGIN_ENV_FILE,
  SEAL_FILE,
  SEAL_MAX_AGE_S,
  SEAL_MAX_AHEAD_S,
  sdkHostDir,
  startMacSdkHost,
  startSupervisorSdk,
  superviseHost,
} from '../../src/supervisor/sdk-mac-host.ts'
import { findPython3 } from '../../src/supervisor/worker-hook.ts'
import { writeWake } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
const sdkVersionBefore = process.env.CLAUDE_AGENT_SDK_VERSION
afterEach(() => {
  // the real SDK notes its own version in this process's environment when a query is made
  if (sdkVersionBefore === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION
  else process.env.CLAUDE_AGENT_SDK_VERSION = sdkVersionBefore
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const NOW = 1_800_000_000_000
const SEC = NOW / 1000
const ON = { enabled: true, filesystem: { denyWrite: ['/nohome/alex/.config/talos/app/sdk-host'] } }
/** What the app writes as `env` for a folder with the switch on (the cache keys and the one git excludes entry). */
const envFor = (real: string, home: string): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(CACHE_ENV).map(([k, d]) => [k, `${real}/.cache/${d}`])),
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.excludesFile',
  GIT_CONFIG_VALUE_0: `${home}/sandbox/excludes-abc`,
})
/** The settings file the planner wrote for the thread: a TS-built sandbox (the app's replaces it), a network object, an env. */
const PLANNED = {
  permissions: { defaultMode: 'default' },
  sandbox: {
    enabled: true,
    filesystem: { allowWrite: ['/built/in/ts'] },
    network: { allowedDomains: ['example.test'] },
  },
  env: { KEEP: 'yes', npm_config_cache: '/old' },
}
const POINTER = ['m_01JBF3V7Q8K2M4N6P8R0S2T41C']
const tmpHome = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkmac-')))
  dirs.push(home)
  return home
}

type Opts = {
  maxLive?: number
  seal?: string | null
  /** The profile the app wrote for the folder (an object is written as is, a string raw), or null: none yet. */
  profile?: unknown
  login?: string | null
  osSandbox?: boolean
  /** The thread's folder is a link to the real one. */
  link?: boolean
  /** The folder's own name (default: plain ASCII). */
  folderName?: string
  /** Runs inside the plan, after the plan read the profile and before the session's query starts. */
  afterPlan?: (x: { home: string; real: string; hash: string }) => void
}

function rig(o: Opts = {}) {
  const home = tmpHome()
  const folder = join(home, o.folderName ?? 'trip-folder')
  mkdirSync(folder)
  const real = realpathSync(folder)
  const hash = folderHash(real)
  const dir = sdkHostDir(home)
  mkdirSync(join(dir, 'sandbox'), { recursive: true })
  mkdirSync(join(dir, 'why'))
  const put = (f: string, v: string | null | undefined, dflt: string) => {
    const t = v === undefined ? dflt : v
    if (t !== null) writeFileSync(join(dir, f), t, { mode: 0o600 })
  }
  put(SEAL_FILE, o.seal, `ok ${SEC}\n`)
  put(
    LOGIN_ENV_FILE,
    o.login,
    JSON.stringify({ HOME: '/nohome/alex', PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-test-not-real' }),
  )
  if (existsSync(join(dir, LOGIN_ENV_FILE))) chmodSync(join(dir, LOGIN_ENV_FILE), 0o600)
  const osOn = o.osSandbox ?? true
  writeFileSync(join(home, 'config.json'), JSON.stringify({ os_sandbox: osOn }))
  const writeProfile = (v: unknown) =>
    writeFileSync(profileFile(home, hash), typeof v === 'string' ? v : JSON.stringify(v))
  const profile =
    o.profile === undefined
      ? { folder: real, sandbox: osOn ? ON : { enabled: false }, env: osOn ? envFor(real, home) : {} }
      : o.profile
  if (profile !== null) writeProfile(profile)
  let cwd = real
  if (o.link) {
    cwd = join(home, 'trip-link')
    symlinkSync(real, cwd)
  }
  const claudeFile = join(home, 'claude-real')
  writeFileSync(claudeFile, '')
  const thread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const, cwd }
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  const audits: Array<[string, Record<string, string> | undefined]> = []
  let plans = 0
  const asked: Array<{ sdk?: true; macHost?: true }> = []
  const w = startMacSdkHost({
    resolveClaude: () => claudeFile,
    now: () => NOW,
    home,
    port: () =>
      ({
        launch: {
          plan: (r: {
            thread: { id: string; cwd: string }
            baseEnv: Record<string, string>
            sessionId: string
            sdk?: true
            macHost?: true
          }) => {
            plans++
            asked.push({ ...(r.sdk ? { sdk: true } : {}), ...(r.macHost ? { macHost: true } : {}) })
            // as the real planner: the settings go in a FILE and the plan names its path (worker-spec.ts)
            const settings = settingsFileFor(home, r.thread.id)
            mkdirSync(join(home, 'workers', r.thread.id), { recursive: true })
            writeFileSync(settings, JSON.stringify(PLANNED))
            o.afterPlan?.({ home, real, hash })
            return {
              launch: {
                session: `t-${r.thread.id}`,
                argv: ['/usr/bin/claude', '--settings', settings, '--session-id', r.sessionId],
                cwd: r.thread.cwd,
                env: { ...r.baseEnv },
              },
              settingsJSON: JSON.stringify(PLANNED),
              cwd: r.thread.cwd,
            }
          },
          sessionSaved: () => true,
        },
        post: async () => 'sent' as const,
      }) as never,
    configReaders: { threads: () => [thread], maxLive: () => o.maxLive ?? null },
    audit: (e: string, f?: Record<string, string>) => void audits.push([e, f]),
    link: { owns: () => false, live: () => 0, bind: () => {} },
    lifecycle: () => null,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    clock,
  } as never)
  const wake = () =>
    writeWake(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: POINTER,
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
  const run = async () => {
    await w.runner.restore()
    wake()
    await w.tick()
    await flush()
  }
  const held = () => audits.find(([e]) => e === 'sdk_start_held')?.[1]?.why
  const settingsNow = () => JSON.parse(readFileSync(settingsFileFor(home, 'trip'), 'utf8')) as Record<string, unknown>
  return {
    settingsNow,
    home,
    real,
    hash,
    cwd,
    claudeFile: realpathSync(claudeFile),
    clock,
    sdk,
    w,
    audits,
    wake,
    run,
    writeProfile,
    held,
    plans: () => plans,
    asked,
  }
}

describe('the supervisor starts the Mac host on a Mac, and only there', () => {
  const pieces = (home: string, audits: string[], sdk: ReturnType<typeof fakeSdkQuery>) =>
    ({
      home,
      port: () => ({
        launch: {
          loginEnv: { current: () => ({}) },
          plan: () => ({ refused: { code: 'start_failed', detail: 'x' } }),
          sessionSaved: () => true,
        },
      }),
      configReaders: { threads: () => [{ ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const }] },
      audit: (e: string) => void audits.push(e),
      link: { owns: () => false, live: () => 0, bind: () => {} },
      lifecycle: () => null,
      queryFn: sdk.queryFn as unknown as SdkQueryFn,
      clock: fakeClock(),
      resolveClaude: () => null,
    }) as never
  const onPlatform = <T>(platform: string, f: () => T): T => {
    const was = superviseHost.platform
    superviseHost.platform = platform
    try {
      return f()
    } finally {
      superviseHost.platform = was
    }
  }
  const wake = (home: string) =>
    writeWake(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: POINTER,
      at: fakeClock().iso(),
      reason: 'message',
      action: 'pointer',
    })
  it('darwin with no sdk-host folder at all: the Mac host is built, its seal is not ok, the start is held (never the generic host’s true)', async () => {
    const userHome = tmpHome()
    const home = macAppHome(userHome)
    mkdirSync(home, { recursive: true })
    const audits: string[] = []
    const w = onPlatform('darwin', () => startSupervisorSdk(pieces(home, audits, fakeSdkQuery()), userHome))
    await w.runner.restore()
    wake(home)
    await w.tick()
    await flush()
    expect(audits).toContain('sdk_start_held')
    expect(w.runner.stateOf('trip')).not.toBe('failed')
  })
  it('the supervisor entry point (cli.ts runSupervisor) starts its SDK runner only through startSupervisorSdk (the chooser)', () => {
    // runSupervisor needs a real tmux (never started in tests), so the call site is read: one start, through the chooser
    const src = readFileSync(join(import.meta.dir, '../../src/supervisor/cli.ts'), 'utf8')
    expect(src).toContain('startSupervisorSdk(')
    expect(src).not.toMatch(/[^a-zA-Z]startSdkRunner\(/)
  })
})

describe('the app’s files', () => {
  const host = (files: Record<string, string>, o: { isFile?: boolean; now?: number; mode?: number | null } = {}) => {
    const audits: string[] = []
    const h = buildMacSdkHost({
      home: '/nohome/alex/h',
      claudePath: () => '/c',
      plan: () => ({ refused: { code: 'start_failed', detail: 'x' } }),
      post: async () => 'sent',
      audit: (e) => void audits.push(e),
      now: () => o.now ?? NOW,
      readFile: (p) => files[p.replace('/nohome/alex/h/sdk-host/', '')] ?? null,
      isFile: () => o.isFile ?? true,
      modeOf: () => (o.mode === undefined ? 0o600 : o.mode),
    })
    return Object.assign(h, { audits })
  }
  it('reads the login env; missing or unparseable or non-string is null (not read yet)', () => {
    expect(host({ [LOGIN_ENV_FILE]: '{"TALOS_APP_HOME":"/x"}' }).loginEnv()?.TALOS_APP_HOME).toBe('/nohome/alex/h')
    expect(host({}).loginEnv()).toBeNull()
    expect(host({ [LOGIN_ENV_FILE]: '{nope' }).loginEnv()).toBeNull()
    expect(host({ [LOGIN_ENV_FILE]: '{"A":1}' }).loginEnv()).toBeNull()
    expect(host({ [LOGIN_ENV_FILE]: '[]' }).loginEnv()).toBeNull()
  })
  it('the login env is refused (null) when group or other can read it, or it is not a plain file; the audit names the mode, never a value', () => {
    const f = { [LOGIN_ENV_FILE]: '{"A":"secret-value"}' }
    expect(host(f, { mode: 0o600 }).loginEnv()).toMatchObject({ A: 'secret-value' })
    expect(host(f, { mode: 0o400 }).loginEnv()).toMatchObject({ A: 'secret-value' })
    for (const mode of [0o644, 0o640, 0o604, 0o666, 0o660]) {
      const h = host(f, { mode })
      expect(h.loginEnv(), mode.toString(8)).toBeNull()
      expect(h.audits).toContain('sdk_host_login_env_mode')
    }
    expect(host(f, { mode: null }).loginEnv()).toBeNull()
  })
  it('seal: fresh ok; missing, malformed, stale, future or not a plain file is not ok', () => {
    const s = (t: string) => ({ [SEAL_FILE]: t })
    expect(host(s(`ok ${SEC}\n`)).sealOk()).toBe(true)
    expect(host(s(`ok ${SEC - SEAL_MAX_AGE_S}\n`)).sealOk()).toBe(true)
    expect(host(s(`ok ${SEC + SEAL_MAX_AHEAD_S}\n`)).sealOk()).toBe(true)
    expect(host({}).sealOk()).toBe(false)
    expect(host(s('ok\n')).sealOk()).toBe(false)
    expect(host(s('yes 1800000000\n')).sealOk()).toBe(false)
    expect(host(s(`ok ${SEC - SEAL_MAX_AGE_S - 1}\n`)).sealOk()).toBe(false) // stale
    expect(host(s(`ok ${SEC + SEAL_MAX_AHEAD_S + 1}\n`)).sealOk()).toBe(false) // from the future
    expect(host(s(`ok ${SEC}\n`), { isFile: false }).sealOk()).toBe(false)
  })
  it('a seal flag that is a link is not ok (real lstat)', () => {
    const x = rig()
    rmSync(join(sdkHostDir(x.home), SEAL_FILE))
    writeFileSync(join(x.home, 'elsewhere'), `ok ${SEC}\n`)
    symlinkSync(join(x.home, 'elsewhere'), join(sdkHostDir(x.home), SEAL_FILE))
    const h = buildMacSdkHost({
      home: x.home,
      claudePath: () => null,
      plan: () => ({ refused: { code: 'start_failed', detail: 'x' } }),
      post: async () => 'sent',
      audit: () => {},
      now: () => NOW,
    })
    expect(h.sealOk()).toBe(false)
  })
  it('a login env file with group or other bits (real stat) is not read', async () => {
    const x = rig()
    chmodSync(join(sdkHostDir(x.home), LOGIN_ENV_FILE), 0o644)
    await x.run()
    expect(x.sdk.children.length).toBe(0)
    expect(x.held()).toBe('no login environment')
  })
})

describe('the runner hosted on the Mac', () => {
  it('a thread whose folder was missing starts with the next message once the folder is back, in the same conversation', async () => {
    const x = rig()
    rmSync(x.real, { recursive: true })
    await x.run()
    expect(x.w.runner.stateOf('trip')).toBe('failed')
    const entry = x.w.runner.entryOf('trip')
    expect(goneFolder(entry ?? undefined)).toBe(x.real)
    mkdirSync(x.real)
    x.wake()
    await x.w.tick()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.w.runner.entryOf('trip')?.session_id).toBe(entry?.session_id as string)
    expect(x.sdk.children.length).toBe(1)
  })

  it('starts one child with the app’s block unchanged, the claude file, the folder’s real path, and the login env with the billing keys stripped', async () => {
    const x = rig()
    await x.run()
    expect(x.sdk.children.length).toBe(1)
    const o = x.sdk.last().options as Record<string, unknown>
    // the block is in the settings FILE the session loads, never an option (the SDK refuses both together)
    expect(o.sandbox).toBeUndefined()
    expect(o.settings).toBe(settingsFileFor(x.home, 'trip'))
    const st = x.settingsNow() as { sandbox: unknown; env: Record<string, string>; permissions: unknown }
    expect(st.sandbox).toEqual({ ...ON, network: PLANNED.sandbox.network }) // the app's block replaces the planned one; the network object stays
    expect(st.env).toEqual({ KEEP: 'yes', ...envFor(x.real, x.home) }) // the app's env over the planned one's keys
    expect(st.permissions).toEqual(PLANNED.permissions)
    expect(o.pathToClaudeCodeExecutable).toBe(x.claudeFile)
    expect(o.cwd).toBe(x.real)
    const env = o.env as Record<string, string>
    expect(env.PATH).toBe('/usr/bin')
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(x.audits.find(([e]) => e === 'sdk_billing_stripped')?.[1]?.vars).toContain('ANTHROPIC_API_KEY')
    expect(JSON.stringify(x.audits)).not.toContain('sk-test-not-real')
  })

  it('a login env that names the app’s own python but no TALOS_APP_HOME: the thread’s hook finds that python', async () => {
    const x = rig()
    const py = join(x.home, 'python', 'python3')
    mkdirSync(join(x.home, 'python'))
    writeFileSync(py, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), { mode: 0o755 })
    writeFileSync(join(sdkHostDir(x.home), LOGIN_ENV_FILE), JSON.stringify({ PATH: '', TALOS_PYTHON: py }))
    await x.run()
    expect(findPython3(x.sdk.last().options?.env as Record<string, string>)).toBe(py)
  })
  it('a thread folder that is a link: the profile is the one keyed by the REAL path, and the session runs in the real path', async () => {
    const x = rig({ link: true })
    expect(x.cwd).not.toBe(x.real)
    await x.run()
    expect(x.sdk.children.length).toBe(1)
    expect((x.sdk.last().options as { cwd: string }).cwd).toBe(x.real)
    expect(x.held()).toBeUndefined()
  })

  it('never two children for one thread: a second wake while it runs starts nothing', async () => {
    const x = rig()
    await x.run()
    x.wake()
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(1)
  })

  const refused = async (x: ReturnType<typeof rig>, why: RegExp) => {
    await x.run()
    expect(x.sdk.children.length).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('failed')
    expect(x.w.runner.entryOf('trip')?.error?.detail).toMatch(why)
  }
  const waits = async (x: ReturnType<typeof rig>, why: RegExp) => {
    await x.run()
    expect(x.sdk.children.length).toBe(0)
    expect(x.plans()).toBe(0)
    expect(x.w.runner.stateOf('trip')).not.toBe('failed') // held for the app, asked again: never failed, never let through
    expect(x.held()).toMatch(why)
    expect(x.held()).toContain(WAITING)
    expect(existsSync(join(x.home, 'sdk-host-requests', `${x.hash}.json`))).toBe(true)
  }
  it('holds (waiting for the app) when the profile is for another folder', async () =>
    waits(rig({ profile: { folder: '/nohome/alex/elsewhere', sandbox: ON, env: {} } }), /another folder/))
  it('holds when the profile is unparseable', async () => waits(rig({ profile: '{enabled' }), /cannot be read/))
  it('holds when the profile has no sandbox block', async () =>
    waits(rig({ profile: { folder: 'x' } }), /cannot be read/))
  it('refuses when the profile’s enabled disagrees with config.json’s os_sandbox (on in config, off in profile)', async () => {
    const x = rig({ osSandbox: true })
    x.writeProfile({ folder: x.real, sandbox: { enabled: false } })
    await refused(x, /disagree/)
  })
  it('refuses when the profile says on and config.json says off', async () => {
    const x = rig({ osSandbox: false })
    x.writeProfile({ folder: x.real, sandbox: ON })
    await refused(x, /disagree/)
  })

  it('a profile that was fine at plan() but is gone when the session starts: no child, the thread failed', async () => {
    const x = rig({ afterPlan: ({ home, hash }) => rmSync(profileFile(home, hash)) })
    await x.run()
    expect(x.plans()).toBe(1)
    expect(x.sdk.children.length).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('failed')
  })
  it('a profile that flips between plan() and the session start (sandbox off in it, on in config): no child, failed', async () => {
    const x = rig({
      afterPlan: ({ home, real, hash }) =>
        writeFileSync(profileFile(home, hash), JSON.stringify({ folder: real, sandbox: { enabled: false } })),
    })
    await x.run()
    expect(x.plans()).toBe(1)
    expect(x.sdk.children.length).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('failed')
  })

  const heldBy = async (x: ReturnType<typeof rig>) => {
    await x.run()
    expect(x.sdk.children.length).toBe(0)
    expect(x.plans()).toBe(0)
    expect(x.held()).toBeDefined()
    expect(x.w.runner.stateOf('trip')).not.toBe('failed')
    return x
  }
  it('holds (no child) when the seal flag is missing, stale, malformed or from the future', async () => {
    await heldBy(rig({ seal: null }))
    await heldBy(rig({ seal: `ok ${SEC - SEAL_MAX_AGE_S - 1}\n` }))
    await heldBy(rig({ seal: 'fine\n' }))
    await heldBy(rig({ seal: `ok ${SEC + SEAL_MAX_AHEAD_S + 1}\n` }))
  })
  it('holds while the login env is not read yet', async () => heldBy(rig({ login: null })))

  it('a missing profile: asks the app once (request file only), holds retryably after 2 s, and starts when the app has written it', async () => {
    const x = rig({ profile: null })
    await x.run()
    expect(x.sdk.children.length).toBe(0)
    expect(x.plans()).toBe(0)
    expect(x.w.runner.stateOf('trip')).not.toBe('failed')
    expect(x.held()).toBe(WAITING)
    const req = join(x.home, 'sdk-host-requests', `${x.hash}.json`)
    expect(JSON.parse(readFileSync(req, 'utf8'))).toEqual({ folder: x.real })
    expect(existsSync(profileFile(x.home, x.hash))).toBe(false) // the bridge never writes the profile
    x.writeProfile({ folder: x.real, sandbox: ON, env: envFor(x.real, x.home) })
    x.clock.advance(1_000)
    await flush()
    expect(x.sdk.children.length).toBe(0) // not before the 2 s
    x.clock.advance(1_100)
    await flush()
    expect(x.sdk.children.length).toBe(1)
  })
})

describe('the folder’s name, non-ASCII', () => {
  it('a session in a non-ASCII folder finds the app’s profile and starts', async () => {
    const x = rig({ folderName: 'trïp café 日本語' })
    expect(x.hash).toBe(createHash('sha256').update(Buffer.from(x.real, 'utf8')).digest('hex').slice(0, 16))
    await x.run()
    expect(x.sdk.children.length).toBe(1)
  })
})

describe('the profile’s env: an allowlist, nothing else passes', () => {
  const real = '/nohome/alex/agent'
  const home = '/nohome/alex/h'
  const good = envFor(real, home)
  const check = (env: unknown, login: Record<string, string> | null = {}) =>
    checkProfileEnv(env, real, home, login, (p) => p)
  it('takes the app’s own env: the eight cache keys and the one git excludes entry', () => {
    expect(check(good)).toEqual({ env: good })
    expect(check({})).toEqual({ env: {} }) // the switch off
  })
  it('never takes PATH, NODE_OPTIONS, LD_*, DYLD_*, ANTHROPIC_* or CLAUDE_*, whatever the value', () => {
    for (const k of [
      'PATH',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ])
      expect(check({ ...good, [k]: `${real}/.cache/x` }), k).toMatchObject({
        reason: expect.stringContaining('never taken'),
      })
  })
  it('takes no key that is not on the list', () => {
    for (const k of ['HOME', 'EDITOR', 'npm_config_registry', 'GIT_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS'])
      expect(check({ ...good, [k]: `${real}/.cache/x` }), k).toMatchObject({
        reason: expect.stringContaining('not on the list'),
      })
  })
  it('a cache value is exactly <folder>/.cache/<its dir>: not outside the folder, not another dir, not another folder’s', () => {
    for (const [k, v] of [
      ['npm_config_cache', '/tmp/evil'],
      ['npm_config_cache', `${real}/.cache/pnpm`],
      ['npm_config_cache', `${real}/.cache/npm/`],
      ['XDG_CACHE_HOME', `${real}/.cache/xdg/../../../x`],
      ['PNPM_HOME', '/nohome/alex/other/.cache/pnpm'],
      ['PLAYWRIGHT_BROWSERS_PATH', `${real}/.cache`],
      ['BUN_INSTALL_CACHE_DIR', 'relative/.cache/bun'],
    ] as const)
      expect(check({ ...good, [k]: v }), `${k}=${v}`).toHaveProperty('reason')
  })
  it('a value that is not text, and an env that is not a map, are refused', () => {
    expect(check({ ...good, npm_config_cache: 5 })).toHaveProperty('reason')
    expect(check(undefined)).toHaveProperty('reason')
    expect(check([])).toHaveProperty('reason')
    expect(check('x')).toHaveProperty('reason')
  })
  it('git: the count is the login env’s own count plus one, and only that index may be set, to core.excludesFile under <home>/sandbox/', () => {
    const git = (n: number, o: Record<string, string> = {}) => ({
      GIT_CONFIG_COUNT: String(n + 1),
      [`GIT_CONFIG_KEY_${n}`]: 'core.excludesFile',
      [`GIT_CONFIG_VALUE_${n}`]: `${home}/sandbox/excludes-abc`,
      ...o,
    })
    expect(check(git(0))).toHaveProperty('env')
    expect(check(git(2), { GIT_CONFIG_COUNT: '2' })).toHaveProperty('env') // the login env had two
    expect(check(git(0), { GIT_CONFIG_COUNT: '2' })).toHaveProperty('reason') // wrong index for the login env's count
    expect(check(git(0), null)).toHaveProperty('reason') // login env not read
    expect(check(git(0), { GIT_CONFIG_COUNT: 'x' })).toHaveProperty('reason')
    expect(check(git(0, { GIT_CONFIG_COUNT: '2' }))).toHaveProperty('reason')
    expect(check(git(0, { GIT_CONFIG_KEY_0: 'core.hooksPath' }))).toHaveProperty('reason')
    expect(check(git(0, { GIT_CONFIG_KEY_0: 'core.excludesfile ' }))).toHaveProperty('reason')
    for (const v of [
      `${real}/sandbox/excludes`, // inside the folder
      `${home}/sandbox/sub/excludes`, // not directly under
      `${home}/sandbox/../x`, // a way out
      `${home}/other/excludes`,
      '/tmp/excludes',
      'sandbox/excludes',
    ])
      expect(check(git(0, { GIT_CONFIG_VALUE_0: v })), v).toHaveProperty('reason')
    expect(check(git(0, { GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/x' }))).toHaveProperty('reason') // another index
    const { GIT_CONFIG_VALUE_0: _v, ...noValue } = git(0)
    expect(check(noValue)).toHaveProperty('reason') // the three together or none
  })
  it('a session whose profile carries a key off the list is held with the reason and the settings file is never written', async () => {
    const x = rig()
    x.writeProfile({ folder: x.real, sandbox: ON, env: { ...envFor(x.real, x.home), NODE_OPTIONS: '--require /x' } })
    await x.run()
    expect(x.sdk.children.length).toBe(0)
    expect(x.plans()).toBe(0)
    expect(x.w.runner.stateOf('trip')).not.toBe('failed')
    expect(x.held()).toContain('NODE_OPTIONS')
    expect(existsSync(settingsFileFor(x.home, 'trip'))).toBe(false)
  })
})

describe('the settings file is where the sandbox goes (the pinned SDK takes no sandbox option beside a settings path)', () => {
  it('the settings are written again when the session starts: a file changed after the plan is put back', async () => {
    const x = rig()
    const gate = macGate({
      home: x.home,
      sealOk: () => true,
      osSandboxOn: () => true,
      loginEnv: () => ({}),
    })
    const f = fakeSdkQuery()
    const file = settingsFileFor(x.home, 'trip')
    mkdirSync(join(x.home, 'workers', 'trip'), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...PLANNED, sandbox: { enabled: false } })) // tampered or stale
    gate.query(f.queryFn as never)({ prompt: [], options: { settings: file, cwd: x.cwd } } as never)
    expect((x.settingsNow() as { sandbox: unknown }).sandbox).toEqual({ ...ON })
    expect(f.last().options.cwd).toBe(x.real)
  })
  it('a settings file that is not the planner’s own for the thread is refused at the plan and at the query', async () => {
    const x = rig()
    const gate = macGate({ home: x.home, sealOk: () => true, osSandboxOn: () => true, loginEnv: () => ({}) })
    const plan = gate.plan(() => ({
      launch: { session: 't-trip', argv: ['/c', '--settings', '/nohome/alex/elsewhere.json'], cwd: x.real, env: {} },
      settingsJSON: '{}',
      cwd: x.real,
    }))
    expect(plan({ thread: { ...FAKE_THREAD, id: 'trip', cwd: x.cwd } } as never)).toMatchObject({
      refused: { code: 'start_failed' },
    })
    const f = fakeSdkQuery()
    expect(() =>
      gate.query(f.queryFn as never)({ prompt: [], options: { settings: '{"a":1}', cwd: x.cwd } } as never),
    ).toThrow()
    expect(() => gate.query(f.queryFn as never)({ prompt: [], options: { cwd: x.cwd } } as never)).toThrow()
  })
  it('a settings file that cannot be written refuses the plan (no child, failed)', async () => {
    const x = rig()
    const gate = macGate({
      home: x.home,
      sealOk: () => true,
      osSandboxOn: () => true,
      loginEnv: () => ({}),
      writeFile: () => {
        throw new Error('disk')
      },
    })
    const file = settingsFileFor(x.home, 'trip')
    mkdirSync(join(x.home, 'workers', 'trip'), { recursive: true })
    writeFileSync(file, JSON.stringify(PLANNED))
    const plan = gate.plan(() => ({
      launch: { session: 't-trip', argv: ['/c', '--settings', file], cwd: x.real, env: {} },
      settingsJSON: '{}',
      cwd: x.real,
    }))
    expect(plan({ thread: { ...FAKE_THREAD, id: 'trip', cwd: x.cwd } } as never)).toMatchObject({
      refused: { code: 'start_failed' },
    })
  })
})

it('refuses the plan before calling the planner when the seal has broken', () => {
  const x = rig()
  const gate = macGate({ home: x.home, sealOk: () => false, osSandboxOn: () => true, loginEnv: () => ({}) })
  const plan = gate.plan(() => {
    throw new Error('unexpected planner call')
  })
  expect(plan({ thread: { ...FAKE_THREAD, id: 'trip', cwd: x.cwd }, sdk: true } as never)).toMatchObject({
    refused: { code: 'start_failed', detail: APP_AWAY },
  })
})

it('refuses the query when the seal breaks after planning', async () => {
  const x = rig({ afterPlan: ({ home }) => rmSync(join(sdkHostDir(home), SEAL_FILE)) })
  await x.run()
  expect(x.plans()).toBe(1)
  expect(x.sdk.children).toHaveLength(0)
})
