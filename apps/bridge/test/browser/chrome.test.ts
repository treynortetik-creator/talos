// The process, lock and version answer are made up. The real browser is in chrome-real.test.ts.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { ChromeKeeper, type ChromeKeeperDeps, type ChromeProcess } from '../../src/browser/chrome.ts'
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
  }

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
      async send<T>() {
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
    },
    ...over,
  }
  const keeper = new ChromeKeeper(deps)
  const lock = (host: string, pid: number) => {
    rmSync(join(profileDir, 'SingletonLock'), { force: true })
    symlinkSync(`${host}-${pid}`, join(profileDir, 'SingletonLock'))
  }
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
  return { keeper, clock, launches, world, profileDir, lock, until, settle, start, up, done }
}
describe('launching', () => {
  test('headless, loopback only, on the given port and profile, with none of the bridge’s environment', async () => {
    const b = box()
    await b.up()
    const l = b.launches[0] as (typeof b.launches)[number]
    expect(l.bin).toBe('/opt/chrome/Chrome')
    expect(l.args).toContain('--remote-debugging-address=127.0.0.1')
    expect(l.args).toContain('--remote-debugging-port=9333')
    expect(l.args).toContain(`--user-data-dir=${b.profileDir}`)
    expect(l.args).toContain('--deny-permission-prompts')
    expect(l.env).toEqual({ HOME: '/home/alex', PATH: '/usr/bin' })
    expect(b.keeper.wsUrl).toBe(URL_A)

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
  const args = '--headless=new --remote-debugging-port=9333'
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
})
describe('keeping it alive', () => {
  test('restarts when the browser exits', async () => {
    const b = box()
    await b.up()
    b.launches[0]?.proc.exit()
    await b.settle()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 2, 'replacement browser')
    await b.done()
  })
})
