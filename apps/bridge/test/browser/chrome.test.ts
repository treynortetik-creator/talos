// The keeper of the one browser (src/browser/chrome.ts): how Chrome is launched, how the bridge knows the browser answering is the
// one it started, when it refuses because the profile is another Chrome's, and keeping it alive. The process, the lock and the
// version answer are made up; the real Chrome is in chrome-real.test.ts.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import {
  ChromeKeeper,
  type ChromeKeeperDeps,
  type ChromeProcess,
  chromeArgs,
  chromeUserAgent,
} from '../../src/browser/chrome.ts'
import { CHROME_BUILD } from '../../src/browser/chrome-build.ts'
import { findChromeForTesting } from '../../src/browser/find-chrome.ts'
import { createLogger } from '../../src/log.ts'

setDefaultTimeout(t(60_000))

const URL_A = 'ws://127.0.0.1:9333/devtools/browser/aaaa-1111'

class FakeProc implements ChromeProcess {
  signals: string[] = []
  private exits: Array<() => void> = []
  private errs: Array<(s: string) => void> = []
  exited = false
  constructor(
    readonly pid: number,
    private readonly dieOn: readonly string[],
  ) {}
  kill(signal: 'SIGTERM' | 'SIGKILL') {
    this.signals.push(signal)
    if (this.dieOn.includes(signal)) this.exit()
  }
  onExit(fn: () => void) {
    this.exits.push(fn)
  }
  onStderr(fn: (s: string) => void) {
    this.errs.push(fn)
  }
  say(s: string) {
    for (const fn of this.errs) fn(s)
  }
  announce(url = URL_A) {
    this.say(`\nDevTools listening on ${url}\n`)
  }
  exit() {
    if (this.exited) return
    this.exited = true
    for (const fn of this.exits) fn()
  }
}

function box(over: Partial<ChromeKeeperDeps> & { dieOn?: string[] } = {}) {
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
    onClose: null as (() => void) | null,
  }
  const logs: string[] = []
  const changes: boolean[] = []
  const deps: ChromeKeeperDeps = {
    clock,
    log: createLogger(null, 'debug', (l) => void logs.push(l)),
    profileDir,
    port: 9333,
    binary: () => '/opt/chrome/Chrome',
    env: { HOME: '/home/alex', PATH: '/usr/bin', TALOS_APP_RELAY_URL: 'https://relay.example.com', SECRET_TOKEN: 'x' },
    spawn: (bin, args, env) => {
      const proc = new FakeProc(1000 + launches.length, over.dieOn ?? ['SIGTERM', 'SIGKILL'])
      launches.push({ bin, args, env, proc })
      world.alive.add(proc.pid)
      proc.onExit(() => world.alive.delete(proc.pid))
      return proc
    },
    fetchVersion: async () => world.version,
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
  /** A second keeper in the same made-up world: the next bridge. */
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
  const up = async () => {
    keeper.start()
    await until(() => launches.length === 1, 'the launch')
    launches[0]?.proc.announce()
    await until(() => keeper.reachable, 'reachable')
  }
  const done = async () => {
    for (const l of launches) l.proc.exit()
    await keeper.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { keeper, another, clock, launches, world, logs, changes, profileDir, lock, unlock, until, settle, up, done }
}

describe('launching', () => {
  test('a Chrome for Testing folder gives a plain Mac Chrome user agent of its major, never HeadlessChrome; an unknown path gives none', () => {
    const ua = chromeUserAgent(
      '/a/browsers/chrome/mac_arm-158.0.8127.88/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/x',
    )
    expect(ua).toContain('Chrome/158.0.0.0 Safari/537.36')
    expect(ua).not.toContain('Headless')
    expect(chromeUserAgent('/opt/chrome/Chrome')).toBeNull()
    expect(chromeArgs('/p', 9333, ua)).toContain(`--user-agent=${ua}`)
  })

  test('headless, loopback only, on the given port and profile, with none of the bridge’s environment', async () => {
    const b = box()
    await b.up()
    const l = b.launches[0] as (typeof b.launches)[number]
    expect(l.bin).toBe('/opt/chrome/Chrome')
    expect(l.args).toEqual([
      '--headless=new',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=9333',
      `--user-data-dir=${b.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--password-store=basic',
      '--use-mock-keychain',
      '--window-size=1280,900',
      'about:blank',
    ])
    expect(l.env).toEqual({ HOME: '/home/alex', PATH: '/usr/bin' })
    expect(b.keeper.wsUrl).toBe(URL_A)
    expect(b.changes).toEqual([true])
    await b.done()
  })

  test('is not reachable until its own Chrome says where it listens', async () => {
    const b = box()
    b.keeper.start()
    await b.until(() => b.launches.length === 1, 'the launch')
    await b.settle()
    expect(b.keeper.reachable).toBe(false)
    b.launches[0]?.proc.say('DevTools listen')
    b.launches[0]?.proc.say(`ing on ${URL_A}\n`) // split across two reads
    await b.until(() => b.keeper.reachable, 'reachable')
    await b.done()
  })

  test('a different browser answering on the port is never taken for its own', async () => {
    const b = box()
    b.world.version = 'ws://127.0.0.1:9333/devtools/browser/someone-else'
    b.keeper.start()
    await b.until(() => b.launches.length === 1, 'the launch')
    b.launches[0]?.proc.announce()
    await b.until(() => b.launches[0]?.proc.exited === true, 'it gives up on this one')
    expect(b.keeper.reachable).toBe(false)
    expect(b.keeper.wsUrl).toBeNull()
    await b.done()
  })

  test('refuses an address that is not on this computer', async () => {
    const b = box()
    b.world.version = 'ws://203.0.113.5:9333/devtools/browser/x'
    b.keeper.start()
    await b.until(() => b.launches.length === 1, 'the launch')
    b.launches[0]?.proc.announce('ws://203.0.113.5:9333/devtools/browser/x')
    await b.settle()
    expect(b.keeper.reachable).toBe(false)
    await b.done()
  })

  test('a Chrome that never starts listening is ended and tried again', async () => {
    const b = box()
    b.keeper.start()
    await b.until(() => b.launches.length === 1, 'the launch')
    await b.settle()
    b.clock.advance(20_000)
    await b.until(() => b.launches[0]?.proc.exited === true, 'ended')
    expect(b.keeper.reason).toContain('did not start')
    await b.settle()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 2, 'the next try')
    await b.done()
  })

  test('says so when Chrome for Testing is not installed, and looks again', async () => {
    let bin: string | null = null
    const b = box({ binary: () => bin })
    b.keeper.start()
    await b.until(() => b.keeper.reason !== null, 'a reason')
    expect(b.keeper.reason).toContain("isn't installed")
    expect(b.keeper.notInstalled).toBe(true)
    expect(b.launches).toEqual([])
    bin = '/opt/chrome/Chrome'
    await b.settle()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 1, 'the launch')
    expect(b.keeper.notInstalled).toBe(false)
    await b.done()
  })

  test('the reason is plain words that do not name the build, and a Chrome that is installed is not "not installed"', async () => {
    const b = box({ binary: () => null })
    b.keeper.start()
    await b.until(() => b.keeper.reason !== null, 'a reason')
    expect(b.keeper.reason).toBe("The browser isn't installed on this computer yet.")
    expect(b.keeper.reason).not.toContain('Chrome for Testing')
    await b.done()
    const c = box()
    c.keeper.start()
    await c.until(() => c.launches.length === 1, 'the launch')
    expect(c.keeper.notInstalled).toBe(false)
    await c.done()
  })

  test('recheck() looks again at once (the browser was just installed) instead of waiting out the back-off', async () => {
    let bin: string | null = null
    const b = box({ binary: () => bin })
    b.keeper.start()
    await b.until(() => b.keeper.notInstalled, 'not installed')
    bin = '/opt/chrome/Chrome'
    b.keeper.recheck()
    await b.until(() => b.launches.length === 1, 'the launch without the clock moving')
    await b.done()
  })

  test('recheck() on a keeper that is stopped or already running does nothing', async () => {
    const b = box()
    b.keeper.recheck()
    expect(b.launches).toEqual([])
    b.keeper.start()
    await b.until(() => b.launches.length === 1, 'the launch')
    b.keeper.recheck()
    await b.settle()
    expect(b.launches).toHaveLength(1)
    await b.done()
  })
})

describe('the profile lock', () => {
  const refused = async (b: ReturnType<typeof box>) => {
    b.keeper.start()
    await b.until(() => b.keeper.reason !== null, 'a reason')
    await b.settle()
    expect(b.launches).toEqual([])
    expect(b.keeper.reachable).toBe(false)
  }

  test('another Chrome holding it: no launch, a plain reason, and a launch once it is free', async () => {
    const b = box()
    b.lock('owner-mac', 4242)
    b.world.alive.add(4242)
    b.world.commands.set(4242, '/Applications/Chrome --user-data-dir=/x --remote-debugging-pipe')
    await refused(b)
    expect(b.keeper.reason).toBe(
      'Another Chrome (process 4242) is using the Talos browser profile. Quit it, or have it connect to this browser instead.',
    )
    b.unlock()
    b.clock.advance(1000)
    await b.until(() => b.launches.length === 1, 'the launch')
    await b.done()
  })

  test('a lock from another computer is respected', async () => {
    const b = box()
    b.lock('other-mac', 4242)
    await refused(b)
    expect(b.keeper.reason).toContain('other-mac')
    await b.done()
  })

  test('a lock left by a process that has ended, or whose number is now something else, is stale', async () => {
    for (const reused of [false, true]) {
      const b = box()
      b.lock('owner-mac', 4242)
      if (reused) {
        b.world.alive.add(4242)
        b.world.commands.set(4242, '/usr/bin/some-daemon')
      }
      await b.up()
      await b.done()
    }
  })

  test('a browser an earlier bridge started on this port and profile is taken over, not launched twice', async () => {
    const b = box()
    b.lock('owner-mac', 4242)
    b.world.alive.add(4242)
    b.world.commands.set(4242, `/x/Chrome --headless=new --remote-debugging-port=9333 --user-data-dir=${b.profileDir}`)
    b.world.listeners = [4242]
    b.keeper.start()
    await b.until(() => b.keeper.reachable, 'reachable')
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
    await b.until(() => b.launches.length === 1, 'a launch')
    await b.done()
  })

  test('the same flags without holding the port, or another profile or port, is not taken over', async () => {
    for (const [cmd, listeners] of [
      ['--remote-debugging-port=9333 --user-data-dir=PROFILE', [77]],
      ['--remote-debugging-port=93330 --user-data-dir=PROFILE', [4242]],
      ['--remote-debugging-port=9333 --user-data-dir=PROFILE-other', [4242]],
    ] as const) {
      const b = box()
      b.lock('owner-mac', 4242)
      b.world.alive.add(4242)
      b.world.commands.set(4242, `/x/Chrome ${cmd.replace('PROFILE', b.profileDir)}`)
      b.world.listeners = [...listeners]
      await refused(b)
      await b.done()
    }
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
    expect(b.world.closes).toEqual([])
    expect(b.launches[0]?.proc.signals).toEqual([])
    expect(b.keeper.reachable).toBe(false)
    b.clock.advance(120_000)
    await b.settle()
    expect(b.launches).toHaveLength(1)
    // the next bridge, with the same profile and port
    b.lock('owner-mac', 1000)
    b.world.commands.set(1000, `/x/Chrome --headless=new --remote-debugging-port=9333 --user-data-dir=${b.profileDir}`)
    b.world.listeners = [1000]
    const next = b.another()
    next.start()
    await b.until(() => next.reachable, 'taken over')
    expect(next.wsUrl).toBe(URL_A)
    expect(b.launches).toHaveLength(1)
    await next.stop()
    expect(b.world.closes).toEqual([])
    await b.done()
  })

  test('stop ends a browser nothing could take over: one on a port Chrome picked, or one still starting', async () => {
    const picked = box({ port: 0 })
    await picked.up()
    picked.world.onClose = () => picked.launches[0]?.proc.exit()
    await picked.keeper.stop()
    expect(picked.world.closes).toEqual([URL_A])
    await picked.done()
    const starting = box()
    starting.keeper.start()
    await starting.until(() => starting.launches.length === 1, 'the launch')
    await starting.keeper.stop()
    expect(starting.launches[0]?.proc.signals).toEqual(['SIGTERM'])
    await starting.done()
  })

  test('close ends the browser properly, so logins are saved, and nothing is launched again', async () => {
    const b = box()
    await b.up()
    b.world.onClose = () => b.launches[0]?.proc.exit()
    await b.keeper.close()
    expect(b.world.closes).toEqual([URL_A])
    expect(b.launches[0]?.proc.signals).toEqual([])
    b.clock.advance(120_000)
    await b.settle()
    expect(b.launches).toHaveLength(1)
    expect(b.keeper.reachable).toBe(false)
    await b.done()
  })

  test('a browser that will not close is killed', async () => {
    const b = box({ dieOn: ['SIGKILL'] })
    await b.up()
    const stopping = b.keeper.close()
    await b.until(() => b.world.closes.length === 1, 'asked to close')
    await b.settle()
    b.clock.advance(5000)
    await stopping
    expect(b.launches[0]?.proc.signals).toEqual(['SIGKILL'])
    await b.done()
  })

  test('stop leaves a browser it did not start running', async () => {
    const b = box()
    b.lock('owner-mac', 4242)
    b.world.alive.add(4242)
    b.world.commands.set(4242, `/x/Chrome --headless=new --remote-debugging-port=9333 --user-data-dir=${b.profileDir}`)
    b.world.listeners = [4242]
    b.keeper.start()
    await b.until(() => b.keeper.reachable, 'reachable')
    await b.keeper.stop()
    expect(b.world.closes).toEqual([])
    await b.done()
  })

  test('closing after a stop that left it running still closes it properly, not by a signal', async () => {
    const b = box()
    await b.up()
    await b.keeper.stop()
    b.lock('owner-mac', 1000)
    b.world.commands.set(1000, `/x/Chrome --remote-debugging-port=9333 --user-data-dir=${b.profileDir}`)
    b.world.listeners = [1000]
    await b.keeper.close()
    expect(b.world.closes).toEqual([URL_A])
    expect(b.launches[0]?.proc.signals).toEqual([])
    await b.done()
  })

  test('close ends a browser an earlier bridge left running, and no other', async () => {
    for (const [port, closes] of [
      [9333, [URL_A]],
      [9444, []],
    ] as const) {
      const b = box()
      b.lock('owner-mac', 4242)
      b.world.alive.add(4242)
      b.world.commands.set(4242, `/x/Chrome --remote-debugging-port=${port} --user-data-dir=${b.profileDir}`)
      b.world.listeners = [4242]
      await b.keeper.close() // never started: the browser is switched off
      expect(b.world.closes).toEqual([...closes])
      expect(b.launches).toEqual([])
      await b.done()
    }
  })
})

describe('finding Chrome for Testing', () => {
  test('takes the newest installed version, by number', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-chrome-home-'))
    const at = (v: string) =>
      join(
        home,
        'Library/Application Support/Talos/browsers/chrome',
        v,
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS',
      )
    expect(findChromeForTesting(home)).toBeNull()
    for (const v of ['mac_arm-99.0.1.1', 'mac_arm-158.0.8127.88', 'mac_arm-158.0.900.1']) {
      mkdirSync(at(v), { recursive: true })
      writeFileSync(join(at(v), 'Google Chrome for Testing'), '')
    }
    expect(findChromeForTesting(home)).toBe(join(at('mac_arm-158.0.8127.88'), 'Google Chrome for Testing'))
    rmSync(home, { recursive: true, force: true })
  })

  test('finds what @puppeteer/browsers writes: the exact path its own computeExecutablePath gives, for both Macs', async () => {
    const { Browser, BrowserPlatform, computeExecutablePath } = await import('@puppeteer/browsers')
    for (const [platform, arch] of [
      [BrowserPlatform.MAC_ARM, 'arm64'],
      [BrowserPlatform.MAC, 'x64'],
    ] as const) {
      const home = mkdtempSync(join(tmpdir(), 'talos-chrome-home-'))
      const cacheDir = join(home, 'Library/Application Support/Talos/browsers')
      const exe = computeExecutablePath({ browser: Browser.CHROME, buildId: CHROME_BUILD, cacheDir, platform })
      expect(exe).toContain(`${platform}-${CHROME_BUILD}`)
      mkdirSync(join(exe, '..'), { recursive: true })
      writeFileSync(exe, '')
      expect(findChromeForTesting(home), arch).toBe(exe)
      expect(exe).toContain(`chrome-mac-${arch}`)
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a newer build wins over an older one even when the Mac kinds differ in their name', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-chrome-home-'))
    const put = (v: string, arch: string) => {
      const d = join(
        home,
        'Library/Application Support/Talos/browsers/chrome',
        v,
        `chrome-mac-${arch}/Google Chrome for Testing.app/Contents/MacOS`,
      )
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'Google Chrome for Testing'), '')
      return join(d, 'Google Chrome for Testing')
    }
    put('mac-158.0.8127.88', 'x64')
    const newer = put('mac_arm-159.0.8154.107', process.arch === 'x64' ? 'x64' : 'arm64')
    expect(findChromeForTesting(home)).toBe(newer)
    rmSync(home, { recursive: true, force: true })
  })
})
