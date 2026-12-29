// The process, lock and version answer are made up. The real browser is in chrome-real.test.ts.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { ChromeKeeper, type ChromeKeeperDeps, type ChromeProcess } from '../../src/browser/chrome.ts'
import { findChromeForTesting } from '../../src/browser/find-chrome.ts'
import { createLogger } from '../../src/log.ts'

setDefaultTimeout(t(60_000))
const URL_A = 'ws://127.0.0.1:9333/devtools/browser/aaaa-1111'
class FakeProc implements ChromeProcess {
  signals: string[] = []
  private exits: Array<() => void> = []
  private errs: Array<(s: string) => void> = []
  exited = false
  constructor(readonly pid: number) {}
  kill(signal: 'SIGTERM' | 'SIGKILL') {
    this.signals.push(signal)
    this.exit()
  }
  onExit = (fn: () => void) => this.exits.push(fn)
  onStderr = (fn: (s: string) => void) => this.errs.push(fn)
  announce(url = URL_A) {
    for (const fn of this.errs) fn(`\nDevTools listening on ${url}\n`)
  }
  exit() {
    if (this.exited) return
    this.exited = true
    for (const fn of this.exits) fn()
  }
}
function box(over: Partial<ChromeKeeperDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-chrome-'))
  const profileDir = join(dir, 'profile')
  mkdirSync(profileDir)
  const clock = fakeClock()
  const launches: Array<{ bin: string; args: string[]; env: Record<string, string>; proc: FakeProc }> = []
  const world = {
    version: URL_A as string | null,
    alive: new Set<number>(),
    commands: new Map<number, string>(),
    listeners: [] as number[],
    closes: [] as string[],
    permissions: [] as unknown[],
    reject: new Set<string>(),
    onClose: null as (() => void) | null,
  }
  const changes: boolean[] = []
  const deps: ChromeKeeperDeps = {
    clock,
    log: createLogger(null, 'debug', () => {}),
    profileDir,
    port: 9333,
    binary: () => '/opt/chrome/Chrome',
    env: { HOME: '/home/alex', PATH: '/usr/bin', TALOS_APP_RELAY_URL: 'https://relay.example.com', SECRET_TOKEN: 'x' },
    spawn: (bin, args, env) => {
      const proc = new FakeProc(1000 + launches.length)
      launches.push({ bin, args, env, proc })
      world.alive.add(proc.pid)
      proc.onExit(() => world.alive.delete(proc.pid))
      return proc
    },
    fetchVersion: async () => world.version,
    connect: async () => ({
      async send<T>(method: string, params?: Record<string, unknown>) {
        world.permissions.push([method, params])
        if (Array.isArray(params?.permissions) && params.permissions.some((p) => world.reject.has(p))) throw new Error()
        return {} as T
      },
      close() {},
    }),
    hostname: () => 'owner-mac',
    pidAlive: (pid) => world.alive.has(pid),
    pidCommand: async (pid) => world.commands.get(pid) ?? null,
    listenerPids: async () => world.listeners,
    closeBrowser: async (url) => {
      world.closes.push(url)
      world.onClose?.()
    },
    ...over,
  }
  const keeper = new ChromeKeeper(deps)
  const another = () => new ChromeKeeper(deps)
  keeper.onChange(() => changes.push(keeper.reachable))
  const lock = (host: string, pid: number) => {
    rmSync(join(profileDir, 'SingletonLock'), { force: true })
    symlinkSync(`${host}-${pid}`, join(profileDir, 'SingletonLock'))
  }
  const unlock = () => rmSync(join(profileDir, 'SingletonLock'), { force: true })
  /** The keeper's work is real promises on a fake clock: waits for what a step should lead to. */
  const until = (cond: () => boolean, what: string) => waitFor(cond, t(3000), what)
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise<void>((res) => setImmediate(res))
  }
  const start = async (url = URL_A) => {
    keeper.start()
    await until(() => launches.length === 1, 'the launch')
    launches[0]?.proc.announce(url)
  }
  const done = async () => {
    for (const l of launches) l.proc.exit()
    await keeper.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  const up = async () => {
    await start()
    await until(() => keeper.reachable, 'reachable')
  }
  return { keeper, another, clock, launches, world, changes, profileDir, lock, unlock, until, settle, start, up, done }
}
describe('launching', () => {
  test('headless, loopback only, on the given port and profile, with none of the bridge’s environment', async () => {
    const b = box()
    await b.up()
    const l = b.launches[0] as (typeof b.launches)[number]
    expect(l.bin).toBe('/opt/chrome/Chrome')
    expect(l.args).toEqual([
      ...'--headless=new --remote-debugging-address=127.0.0.1 --remote-debugging-port=9333'.split(' '),
      `--user-data-dir=${b.profileDir}`,
      ...'--no-first-run --no-default-browser-check --deny-permission-prompts'.split(' '),
      ...'--disable-notifications --disable-media-stream --disable-geolocation'.split(' '),
      '--disable-features=MediaRouter,CastMediaRouteProvider,DialMediaRouteProvider,CastStreaming,NativeNotifications,SystemNotifications',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-mdns',
      ...'--password-store=basic --use-mock-keychain --window-size=1280,900 about:blank'.split(' '),
    ])
    const permissions = ['clipboardSanitizedWrite', 'storageAccess']
    expect(b.world.permissions).toEqual([['Browser.grantPermissions', { permissions }]])
    expect(l.env).toEqual({ HOME: '/home/alex', PATH: '/usr/bin' })
    expect(b.keeper.wsUrl).toBe(URL_A)
    expect(b.changes).toEqual([true])
    await b.done()
  })
  test('a different browser on the port, or an address elsewhere, is never taken for its own', async () => {
    const elsewhere = 'ws://203.0.113.5:9333/devtools/browser/x'
    for (const [version, said] of [['ws://127.0.0.1:9333/devtools/browser/someone-else'], [elsewhere, elsewhere]]) {
      const b = box()
      b.world.version = version as string
      await b.start(said)
      await b.until(() => b.launches[0]?.proc.exited === true, 'it gives up on this one')
      expect([b.keeper.reachable, b.keeper.wsUrl]).toEqual([false, null])
      await b.done()
    }
  })
  test('says so when Chrome for Testing is not installed, and looks again', async () => {
    let bin: string | null = null
    const b = box({ binary: () => bin })
    b.keeper.start()
    await b.until(() => b.keeper.reason !== null, 'a reason')
    expect(b.keeper.reason).toContain("isn't installed")
    expect([b.keeper.notInstalled, b.launches]).toEqual([true, []])
    bin = '/opt/chrome/Chrome'
    await b.settle()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 1, 'the launch')
    expect(b.keeper.notInstalled).toBe(false)
    await b.done()
  })
})
describe('the profile lock', () => {
  const held = (args: string, over: Partial<ChromeKeeperDeps> = {}) => {
    const b = box(over)
    b.lock('owner-mac', 4242)
    b.world.alive.add(4242)
    b.world.commands.set(4242, `/x/Chrome ${args} --user-data-dir=${b.profileDir}`)
    b.world.listeners = [4242]
    b.keeper.start()
    return b
  }
  test('another browser keeps the profile until it closes', async () => {
    const b = held('--remote-debugging-pipe')
    await b.until(() => b.keeper.reason !== null, 'a reason')
    await b.settle()
    expect([b.launches, b.keeper.reachable, b.world.closes]).toEqual([[], false, []])
    expect(b.keeper.reason).toBe(
      'Another Chrome (process 4242) is using the Talos browser profile. Quit it, or have it connect to this browser instead.',
    )
    b.unlock()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 1, 'the launch')
    await b.done()
  })
  const args = '--headless=new --remote-debugging-port=9333'
  test('an older browser restarts with prompts off even if grants fail', async () => {
    const b = held(args)
    b.world.reject = new Set(['clipboardSanitizedWrite', 'storageAccess'])
    await b.settle()
    expect(b.world.closes).toEqual([URL_A])
    b.unlock()
    b.clock.advance(1000)
    await b.up()
    expect(b.launches[0]?.args).toEqual(expect.arrayContaining(['--deny-permission-prompts', '--restore-last-session']))
    await b.done()
  })
  test('one that never closes is ended by its own pid, but not with somebody else on the port', async () => {
    for (const on of [[4242], [], [4242, 7]]) {
      const killed: number[] = []
      const b = held(args, { killBrowser: (pid) => void killed.push(pid) })
      await b.until(() => b.world.closes.length === 1, 'the request to close')
      b.world.listeners = on
      for (let i = 0; i < 40; i++) await b.settle().then(() => b.clock.advance(1000))
      expect(killed).toEqual(on.length > 1 ? [] : [4242])
      await b.done()
    }
  })
  test('a browser with prompts off stays open and keeps the supported grant', async () => {
    const b = held(`${args} --deny-permission-prompts`)
    b.world.reject.add('clipboardSanitizedWrite')
    await b.until(() => b.keeper.reachable, 'reachable')
    expect(b.world.permissions.at(-1)).toEqual(['Browser.grantPermissions', { permissions: ['storageAccess'] }])
    expect(b.launches).toEqual([])
    expect(b.keeper.wsUrl).toBe(URL_A)
    // it ends: noticed, and a new one is launched
    b.world.alive.delete(4242)
    b.world.version = null
    b.unlock()
    b.clock.advance(5000)
    await b.until(() => !b.keeper.reachable, 'down')
    await b.settle()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 1, 'the launch')
    await b.done()
  })
})
describe('keeping it alive', () => {
  test('restarts after it ends, waiting longer each time, and from the start again after a good run', async () => {
    const b = box()
    await b.up()
    const delays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]
    for (const [i, delay] of delays.entries()) {
      b.launches[i]?.proc.exit()
      await b.settle()
      expect(b.keeper.reachable).toBe(false)
      b.clock.advance(delay - 1)
      await b.settle()
      expect(b.launches).toHaveLength(i + 1)
      b.clock.advance(1)
      await b.until(() => b.launches.length === i + 2, `launch ${i + 2}`)
    }
    const last = b.launches.at(-1) as (typeof b.launches)[number]
    last.proc.announce()
    await b.until(() => b.keeper.reachable, 'reachable')
    b.clock.advance(60_000)
    await b.settle()
    last.proc.exit()
    await b.settle()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === delays.length + 2, 'soon again')
    await b.done()
  })
  test('stop leaves the browser on its port running, and the next bridge takes it over', async () => {
    const b = box()
    await b.up()
    await b.keeper.stop()
    expect([b.world.closes, b.launches[0]?.proc.signals, b.keeper.reachable]).toEqual([[], [], false])
    b.clock.advance(120_000)
    await b.settle()
    expect(b.launches).toHaveLength(1)
    // the next bridge, with the same profile and port
    b.lock('owner-mac', 1000)
    b.world.commands.set(1000, `/x/Chrome ${b.launches[0]?.args.join(' ')}`)
    b.world.listeners = [1000]
    const next = b.another()
    next.start()
    await b.until(() => next.reachable, 'taken over')
    expect(next.wsUrl).toBe(URL_A)
    expect(b.world.permissions).toHaveLength(2)
    expect(b.launches).toHaveLength(1)
    await next.stop()
    expect(b.world.closes).toEqual([])
    await b.done()
  })
  test('close ends the browser properly, so logins are saved, and nothing is launched again', async () => {
    const b = box()
    await b.up()
    b.world.onClose = () => b.launches[0]?.proc.exit()
    await b.keeper.close()
    expect([b.world.closes, b.launches[0]?.proc.signals]).toEqual([[URL_A], []])
    b.clock.advance(120_000)
    await b.settle()
    expect([b.launches.length, b.keeper.reachable]).toEqual([1, false])
    await b.done()
  })
})
describe('finding Chrome for Testing', () => {
  test('takes the newest installed version, by number', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-chrome-home-'))
    const root = join(home, 'Library/Application Support/Talos/browsers/chrome')
    const at = (v: string) => join(root, v, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS')
    expect(findChromeForTesting(home)).toBeNull()
    for (const v of ['mac_arm-99.0.1.1', 'mac_arm-158.0.8127.88', 'mac_arm-158.0.900.1']) {
      mkdirSync(at(v), { recursive: true })
      writeFileSync(join(at(v), 'Google Chrome for Testing'), '')
    }
    expect(findChromeForTesting(home)).toBe(join(at('mac_arm-158.0.8127.88'), 'Google Chrome for Testing'))
    rmSync(home, { recursive: true, force: true })
  })
})
