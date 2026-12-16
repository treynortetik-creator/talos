// A Linux or WSL box with no tmux (or one too old): `supervise` still runs Main when Main's runtime is the SDK (it needs no pane), and
// refuses, as it always did, when Main would run on the CLI. What needs tmux then fails with a line the owner can read.
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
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
import type { MainStatus } from '@talos-app/protocol'
import { fakeSdkQuery, t } from '@talos-app/testkit'
import { noPanesMarked, TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { mainPaneHost } from '../../src/supervisor/main-pane-host.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { NO_PANE_LINE, NO_TMUX_LINE, NoPaneHost } from '../../src/supervisor/no-pane-host.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { workerPortFor } from '../../src/supervisor/worker-port-wiring.ts'
import { cleanupHomes, setup } from '../worker-lifecycle/harness.ts'
import { discardTraces } from '../worker-lifecycle/trace.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

const roots: string[] = []
const saved = {
  platform: superviseHost.platform,
  path: process.env.PATH,
  shell: process.env.SHELL,
  sigint: process.listeners('SIGINT'),
  sigterm: process.listeners('SIGTERM'),
}
beforeEach(() => {
  superviseHost.platform = 'linux'
})
afterEach(() => {
  superviseHost.platform = saved.platform
  if (saved.path === undefined) delete process.env.PATH
  else process.env.PATH = saved.path
  if (saved.shell === undefined) delete process.env.SHELL
  else process.env.SHELL = saved.shell
  // the supervisor registers its signal handlers once per run: a run that ended keeps the unused one
  for (const [name, was] of [
    ['SIGINT', saved.sigint],
    ['SIGTERM', saved.sigterm],
  ] as const)
    for (const l of process.listeners(name)) if (!was.includes(l)) process.removeListener(name, l as never)
  cleanFakeMainHosts()
  discardTraces() // this file has no goldens: the harness's recorders are dropped, not left for the next file
  cleanupHomes()
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

/** A Linux home whose supervisor.json asks for `runtime`, and a PATH with `ps` and no tmux. */
function noTmuxWorld(runtime: 'cli' | 'sdk') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-notmux-')))
  roots.push(root)
  const home = join(root, 'app')
  const userHome = join(root, 'user')
  const agent = join(root, 'agent')
  for (const d of [home, userHome, agent]) mkdirSync(d, { recursive: true })
  writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent, main: { runtime } }))
  const bin = join(root, 'bin') // ps only (the lock reads its own start time with it), no tmux
  mkdirSync(bin)
  symlinkSync('/bin/ps', join(bin, 'ps'))
  process.env.PATH = bin
  process.env.SHELL = '/usr/bin/false' // a login shell that fails: the supervisor's own PATH is all it has
  const log = () => {
    try {
      return readFileSync(join(home, SUPERVISOR_FILES.log), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { event: string; why?: string })
    } catch {
      return []
    }
  }
  return { root, home, userHome, log }
}

it('no tmux and Main on the cli: refused with the same line and exit 1', async () => {
  const w = noTmuxWorld('cli')
  const err: string[] = []
  const code = await cmdSupervise({ home: w.home, userHome: w.userHome } as never, [], {
    out: () => {},
    err: (l: string) => err.push(l),
  } as never)
  expect(code).toBe(1)
  expect(err).toEqual(['talos-app supervise: tmux 3.2 or newer is needed (install the tmux package)'])
  expect(w.log().some((e) => e.event === 'supervisor_start')).toBe(false)
})

// The whole supervise run on a Mac still takes darwin paths that superviseHost cannot switch (the sign-in token stamp reads the keychain,
// the launch environment and process lookups ask process.platform), so it never reached a clean stop there. The feature is Linux/WSL's
// alone, and the Linux lane runs this test.
// skip: darwin paths (keychain token stamp, process.platform checks) the supervise seam cannot switch; Linux/WSL-only feature, run on the Linux lane
it.skipIf(process.platform === 'darwin')(
  'no tmux and Main on the SDK: the supervisor starts, audits tmux_absent once and says what is off',
  async () => {
    const w = noTmuxWorld('sdk')
    const out: string[] = []
    const err: string[] = []
    const run = cmdSupervise({ home: w.home, userHome: w.userHome } as never, [], {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
    } as never)
    // started: its own start line is in the log (an exit 1 would have ended the run instead)
    let ended: number | null = null
    void run.then((c) => {
      ended = c
    })
    // waited by the clock, not by turns of the loop: a slower machine (a Mac runner) takes longer to start than a fixed number of turns
    const until = Date.now() + t(20_000)
    while (Date.now() < until && ended === null && !w.log().some((e) => e.event === 'supervisor_start'))
      await new Promise<void>((r) => setTimeout(r, 20))
    // the signal handlers are the last thing it sets up: until they are there a SIGTERM would be lost and the run would never end
    while (Date.now() < until && ended === null && process.listenerCount('SIGTERM') === saved.sigterm.length)
      await new Promise<void>((r) => setTimeout(r, 20))
    expect({ ended, handlers: process.listenerCount('SIGTERM') > saved.sigterm.length }).toEqual({
      ended: null,
      handlers: true,
    })
    const marked = noPanesMarked(w.home) // while it runs: the bridge's terminal flip reads it
    const seen = w.log().filter((e) => e.event === 'tmux_absent')
    const started = w.log().some((e) => e.event === 'supervisor_start')
    process.emit('SIGTERM')
    const code = await run
    expect({ started, code, err }).toEqual({ started: true, code: 0, err: [] })
    expect(marked).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.why).toBe('missing')
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('CLI threads')
    expect(out[0]).toContain("agent's screen")
    expect(out[0]).toContain('tmux')
  },
  t(30_000),
)

it('the pane host with no tmux refuses with a line that names tmux, never the Mac’s line', async () => {
  const host = mainPaneHost({ tmux: null, conf: '/x', socket: undefined, launchDir: '/y', noTmuxLine: NO_TMUX_LINE })
  expect(host).toBeInstanceOf(NoPaneHost)
  await expect(host.start({} as never)).rejects.toThrow(NO_TMUX_LINE)
  await expect(host.restart({} as never)).rejects.toThrow(NO_TMUX_LINE)
  expect(NO_TMUX_LINE).toContain('tmux')
  expect(NO_TMUX_LINE).not.toContain('Mac')
  // the Mac's own host (no line given) keeps its words
  await expect(
    mainPaneHost({ tmux: null, conf: '/x', socket: undefined, launchDir: '/y' }).start({} as never),
  ).rejects.toThrow(NO_PANE_LINE)
})

it('a CLI thread start with no tmux fails with the tmux line, not a crash or a hang', async () => {
  const port = workerPortFor({
    home: '/home/alex/.config/talos/app',
    userHome: '/home/alex',
    tmux: null,
    noTmuxLine: NO_TMUX_LINE,
    main: {},
    configReaders: {},
    launchCfg: () => null,
  } as never)
  const host = port.panes.hostFor('trip')
  await expect(host.start({} as never)).rejects.toThrow(NO_TMUX_LINE)
  expect(await host.probe()).toEqual({ kind: 'unknown' }) // unknown, never "gone": a record is not rewritten on a guess
})

/** A Linux Main runtime on the SDK (a fake query) with the given pane host; `setRuntime` rewrites supervisor.json as the owner would. */
function linuxMain(host: MainDeps['host']) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-notmux-main-')))
  roots.push(root)
  const home = join(root, 'app')
  const userHome = join(root, 'user')
  const agent = join(root, 'agent')
  for (const d of [home, userHome, agent]) mkdirSync(d, { recursive: true })
  const setRuntime = (runtime: 'cli' | 'sdk') =>
    writeFileSync(join(home, 'supervisor.json'), JSON.stringify({ agent_dir: agent, main: { runtime } }))
  setRuntime('sdk')
  const audit: Array<{ e: string; f?: Record<string, string> }> = []
  const published: MainStatus[] = []
  let now = 100
  const deps: MainDeps = {
    host,
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    newSessionId: () => '11111111-2222-3333-4444-555555555555',
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, userHome),
    loginEnv: () => ({ TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => false,
    markConversationSeen: () => {},
    random: () => 0,
    now: () => now,
    wallMs: () => now * 1000,
    isDir: () => true,
    audit: (e, f) => audit.push({ e, f }),
    publish: (s) => published.push(s),
  }
  const sdk = fakeSdkQuery({})
  const main = new MainRuntime(home, deps, sdk.queryFn)
  const advance = async (s: number) => {
    now += s
    await main.tick()
    await new Promise<void>((r) => setImmediate(r))
  }
  return { home, main, sdk, audit, published, setRuntime, advance, deps }
}

it('Main switched from the SDK to cli while tmux is missing: it stops with the tmux line once, and no restart loop follows', async () => {
  const host = new NoPaneHost(NO_TMUX_LINE)
  let starts = 0
  const start = host.start.bind(host)
  host.start = (l) => {
    starts++
    return start(l)
  }
  const w = linuxMain(host)
  await w.main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(1) // on the SDK, no pane asked
  expect(starts).toBe(0)
  w.setRuntime('cli') // the owner's switch: the config is read again at every start
  for (let i = 0; i < 12 && w.main.status().stopReason !== 'start_failed'; i++) await w.advance(10)
  expect(w.main.status().stopReason).toBe('start_failed')
  expect(w.audit.filter((a) => a.e === 'start_failed').map((a) => a.f?.why)).toEqual([NO_TMUX_LINE])
  const attempts = starts
  expect(attempts).toBeGreaterThan(0)
  for (let i = 0; i < 20; i++) await w.advance(60) // a long quiet stretch: nothing is tried again
  expect(starts).toBe(attempts)
  expect(w.audit.filter((a) => a.e === 'start_failed')).toHaveLength(1)
  w.main.halt()
})

it('a terminal request (the lease) never moves SDK Main to a pane that cannot start: it stays on the SDK through ticks', async () => {
  const lease = (w: ReturnType<typeof linuxMain>) => {
    mkdirSync(join(w.home, 'sdk-host-requests'), { recursive: true })
    writeFileSync(join(w.home, 'sdk-host-requests', '.main-terminal'), JSON.stringify(w.deps.wallMs() + 15 * 60_000))
  }
  // the control: with a host that can start a pane, the same lease does move Main off the SDK
  const control = linuxMain(new FakeHost())
  await control.main.attachOrStart(true)
  lease(control)
  for (let i = 0; i < 4; i++) await control.advance(6)
  expect(control.sdk.last().closed).toBe(true)
  control.main.halt()
  // no tmux: the lease is ignored
  const w = linuxMain(new NoPaneHost(NO_TMUX_LINE))
  await w.main.attachOrStart(true)
  lease(w)
  for (let i = 0; i < 6; i++) await w.advance(6)
  expect(w.sdk.last().closed).toBe(false)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.main.status().phase).toBe('running')
  expect(w.audit.some((a) => a.e === 'start_failed')).toBe(false)
  w.main.halt()
})

it('the bridge’s terminal flip with no tmux on the supervisor flips nothing: Main and an SDK thread stay on the SDK and the open is answered as having no pane', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-notmux-flip-')))
  roots.push(root)
  mkdirSync(join(root, 'run'), { recursive: true })
  const runtimes: Record<string, 'sdk' | 'cli'> = { trip: 'sdk' }
  const set: string[] = []
  const flip = (marked: boolean) => {
    if (marked) writeFileSync(join(root, 'run', 'no-tmux'), 'no tmux\n')
    return new TerminalFlip({
      home: root,
      clock: { now: () => 1_000_000 },
      mainSdk: () => true,
      noPanes: () => noPanesMarked(root),
      runtime: (t) => runtimes[t] ?? null,
      setRuntime: (t, to) => {
        set.push(`${t}:${to}`)
        return true
      },
      audit: () => {},
    })
  }
  // the control: with panes available the same opens do flip (so this test fails if the guard is dropped)
  expect(flip(false).open('main')).toBe('flipped')
  expect(flip(false).open('trip')).toBe('flipped')
  rmSync(join(root, 'sdk-host-requests', '.main-terminal'), { force: true })
  rmSync(join(root, 'terminal-flips.json'), { force: true })
  set.length = 0
  runtimes.trip = 'sdk'
  const refused = flip(true)
  expect(refused.open('main')).toBe('native')
  expect(refused.open('trip')).toBe('native')
  expect(set).toEqual([])
  expect(existsSync(join(root, 'sdk-host-requests', '.main-terminal'))).toBe(false)
})

it('a CLI thread start with no tmux ends as a failed session whose error is the tmux line', async () => {
  const x = setup({ hosts: new Map([['trip', new NoPaneHost(NO_TMUX_LINE) as never]]) })
  await x.tick()
  await x.m.start('trip')
  await x.tick(2)
  expect(x.m.state('trip')).toBe('failed')
  expect(JSON.stringify(x.m.entry('trip')?.error)).toContain(NO_TMUX_LINE)
  expect(x.audit.some(([e]) => e === 'worker_start')).toBe(false)
})
