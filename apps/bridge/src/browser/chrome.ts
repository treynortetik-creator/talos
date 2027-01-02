// The one browser, kept alive by the bridge: Chrome for Testing, headless, its DevTools port on loopback only, with the owner's
// Talos browser profile (the owner's saved logins). The agent's browser tools connect to the same port, so both see the same tabs and cookies.
//
// Identity: a browser is "ours" only when the child this process started says on its own stderr where it listens, and the
// version answer on that port names the same address. Anything else on the port is never taken for it. (Chrome writes no
// DevToolsActivePort file for a fixed port.) One exception: a Chrome an earlier bridge started, which survived it, is taken over
// when the profile's lock names a live process whose command line has this very port and profile AND that process is the one
// listening on the port.
//
// The profile belongs to one Chrome at a time. When another holds its lock (`SingletonLock`, a link named `<host>-<pid>`), nothing
// is launched and the reason is said; the keeper looks again, with the same back-off as after a crash.
//
// Stopping the bridge leaves the browser on its fixed port running, with its tabs and the agent's work, for the next bridge to
// take over; only one nothing could take over (on a port Chrome picked, or still starting) is ended with the keeper. Switching
// the feature off closes it. Ending: `Browser.close`, because a signal ends Chrome without writing its newest cookies, and a
// login would be lost. Chrome runs in its own process group, so a signal to the bridge's group does not cut it off mid-write.
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'
import type { Clock } from '../clock.ts'
import type { Logger } from '../log.ts'
import { runTool } from '../supervisor/proc.ts'
import { type Cdp, connectCdp, LOOPBACK_BROWSER_URL } from './cdp.ts'

export const BROWSER_PORT = 9333
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 16_000, 30_000] as const
/** A browser that stayed up this long starts the back-off over. */
const GOOD_RUN_MS = 60_000
/** How long a Chrome has to say where it listens and to answer there. */
const START_MS = 20_000
/** The wait before a Chrome that has not answered yet is asked again. */
const ASK_AGAIN_MS = 250
const CHECK_MS = 5000
const CLOSE_MS = 5000
const RESTART_CLOSE_MS = 30_000

export type ChromeProcess = {
  pid: number | undefined
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
  /** Said once when it has ended, also when it could not be started. */
  onExit(fn: () => void): void
  onStderr(fn: (chunk: string) => void): void
}

export type ChromeKeeperDeps = {
  clock: Clock
  log: Logger
  profileDir: string
  /** The DevTools port; 0 lets Chrome pick one (tests). */
  port: number
  /** Where Chrome is now, looked up at each launch (it may be installed later). */
  binary(): string | null
  /** The environment Chrome is picked from; only a short list of it is passed on. */
  env?: Record<string, string | undefined>
  spawn?(binary: string, args: string[], env: Record<string, string>): ChromeProcess
  /** `webSocketDebuggerUrl` of `/json/version` on a loopback port, or null when there was no usable answer (yet). */
  fetchVersion?(port: number): Promise<string | null>
  hostname?(): string
  pidAlive?(pid: number): boolean
  /** The command line of a process, or null. */
  pidCommand?(pid: number): Promise<string | null>
  /** The processes listening on a TCP port. */
  listenerPids?(port: number): Promise<number[]>
  closeBrowser?(wsUrl: string): Promise<void>
  killBrowser?(pid: number): void
  connect?(wsUrl: string): Promise<Pick<Cdp, 'send' | 'close'>>
}

/**
 * The user agent sites see: a plain Mac Chrome of the binary's major version. Headless Chrome calls itself HeadlessChrome, and
 * sites like X and LinkedIn challenge or refuse that login. The major is read from Chrome for Testing's folder name
 * (`mac_arm-158.0.8127.88`); none found, no override.
 */
export function chromeUserAgent(binary: string): string | null {
  const major = /[-/](\d{2,4})\.\d+\.\d+\.\d+\//.exec(binary)?.[1]
  return major
    ? `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
    : null
}

export function chromeArgs(
  profileDir: string,
  port: number,
  userAgent: string | null = null,
  restore = false,
): string[] {
  return [
    '--headless=new',
    ...(userAgent ? [`--user-agent=${userAgent}`] : []),
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // After a hard end (a crash, the Mac going off) Chrome offers the old tabs in a bubble and saves no tabs until it is answered.
    // Nobody sees it here, so the tabs would be lost at every rest from then on
    '--hide-crash-restore-bubble',
    '--deny-permission-prompts',
    '--disable-notifications',
    '--disable-media-stream',
    '--disable-geolocation',
    // Skip local discovery and direct UDP candidates. Leave WebRTC's local address masking on.
    '--disable-features=MediaRouter,CastMediaRouteProvider,DialMediaRouteProvider,CastStreaming,NativeNotifications,SystemNotifications',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-mdns',
    // The agent's browser tools made this profile with these two: without them its saved logins cannot be read, and macOS asks
    // for the keychain on a screen nobody sees
    '--password-store=basic',
    '--use-mock-keychain',
    '--window-size=1280,900',
    restore ? '--restore-last-session' : 'about:blank',
  ]
}

const PASSED_ENV = ['HOME', 'PATH', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ'] as const
/** What Chrome gets of the environment: none of the bridge's own variables, tokens or addresses. */
export function chromeEnv(from: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of PASSED_ENV) if (from[k] !== undefined) out[k] = from[k] as string
  return out
}

function spawnChrome(binary: string, args: string[], env: Record<string, string>): ChromeProcess {
  const child = nodeSpawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'], env, detached: true })
  const exits: Array<() => void> = []
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    for (const fn of exits) fn()
  }
  child.on('exit', end)
  child.on('error', end)
  child.stderr?.on('error', () => {})
  // neither the process nor its pipe keeps the bridge's process alive
  child.unref()
  ;(child.stderr as unknown as { unref?(): void } | null)?.unref?.()
  return {
    pid: child.pid,
    kill: (signal) => void child.kill(signal),
    onExit: (fn) => void exits.push(fn),
    onStderr: (fn) => void child.stderr?.setEncoding('utf8').on('data', fn),
  }
}

async function versionOf(port: number): Promise<string | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })
    const body = (await res.json()) as { webSocketDebuggerUrl?: unknown }
    return typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : null
  } catch {
    return null
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// By full path and with an empty environment: nothing the bridge inherited chooses what answers these two questions.
async function commandOf(pid: number): Promise<string | null> {
  const r = await runTool(['/bin/ps', '-ww', '-p', String(pid), '-o', 'command='], {}, 5000)
  return r.ok ? r.out.trim() || null : null
}
async function listenersOn(port: number): Promise<number[]> {
  const r = await runTool(['/usr/sbin/lsof', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {}, 5000)
  return r.ok ? r.out.split('\n').map(Number).filter(Boolean) : []
}

async function askToClose(wsUrl: string): Promise<void> {
  const cdp = await connectCdp(wsUrl, { timeoutMs: 3000 })
  // the browser may end before it answers
  await cdp.send('Browser.close').catch(() => {})
  cdp.close()
}

type Running = {
  permissions: Pick<Cdp, 'close'> | null
  url: string
  child: ChromeProcess | null
  pid: number
  since: number
}

export class ChromeKeeper {
  private running: Running | null = null
  private child: ChromeProcess | null = null
  private timer: unknown = null
  private attempt = 0
  private stopped = true
  private why: string | null = null
  private missing = false
  private restore = false
  private closing: { pid: number; cmd: string; deadline: number } | null = null
  private warnedPermissions = false
  private listeners: Array<() => void> = []
  private exited: Promise<void> = Promise.resolve()

  constructor(private readonly d: ChromeKeeperDeps) {}

  get reachable(): boolean {
    return this.running !== null
  }
  get wsUrl(): string | null {
    return this.running?.url ?? null
  }
  /** The process this keeper started and is still running, if any. */
  get pid(): number | undefined {
    return this.child?.pid
  }
  /** Why there is no browser, in plain words; null while there is one or before the first look. */
  get reason(): string | null {
    return this.why
  }
  /** There is no browser on this computer to start (as opposed to one that would not start). */
  get notInstalled(): boolean {
    return this.missing
  }
  onChange(fn: () => void): void {
    this.listeners.push(fn)
  }

  /** The browser was just installed: looks for it now instead of after the back-off. Does nothing while stopped or running. */
  recheck(): void {
    if (this.stopped || this.running || this.child) return
    this.clear()
    void this.look()
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    void this.look()
  }

  /** Stops looking. A browser the next bridge can take over is left running; any other this keeper started is ended. */
  async stop(): Promise<void> {
    const keep = this.d.port !== 0 && this.running !== null
    this.stopped = true
    this.closing = null
    this.clear()
    if (!keep) return this.endChild()
    // let go of: it is nobody's child to signal from here on
    this.child = null
    this.set(null)
  }

  /** The browser is no longer wanted: ends the one this keeper started or took over, or one an earlier bridge left running. */
  async close(restoreTabs = false): Promise<void> {
    this.stopped = true
    this.closing = null
    this.clear()
    const url = this.running?.url ?? (this.child ? null : await this.leftover())
    if (restoreTabs && url) {
      this.restore = true
      // A bridge update can fall between Browser.close and the next request. Chrome saves the tabs itself.
      try {
        writeFileSync(this.restoreMark, '', { flag: 'wx', mode: 0o600 })
      } catch {}
    }
    if (this.child) return this.endChild()
    this.set(null)
    if (!url) return
    const pid = restoreTabs && this.lock()?.pid
    await (this.d.closeBrowser ?? askToClose)(url).catch(() => {})
    // A browser we took over can answer before it finishes saving. Don't take it over again as it exits.
    const until = this.d.clock.now() + CLOSE_MS
    while (pid && this.lock()?.pid === pid && this.d.clock.now() < until)
      await new Promise<void>((resolve) => this.d.clock.setTimeout(resolve, ASK_AGAIN_MS))
  }

  private get restoreMark(): string {
    return join(this.d.profileDir, 'talos-restore-tabs')
  }

  /**
   * Whether the last browser ended hard. Its stored session may be from long before, with tabs closed since then, so it is not brought
   * back. Chrome's mark of it is taken away: a blank start with the mark saves no tabs and keeps the mark, at every rest from then on.
   */
  private crashed(): boolean {
    const file = join(this.d.profileDir, 'Default', 'Preferences')
    try {
      const was = readFileSync(file, 'utf8')
      const now = was.replace('"exit_type":"Crashed"', '"exit_type":"Normal"')
      if (now === was) return false
      writeFileSync(`${file}.talos`, now, { mode: 0o600 })
      renameSync(`${file}.talos`, file)
      return true
    } catch (e) {
      const none = (e as NodeJS.ErrnoException).code === 'ENOENT'
      if (!none) this.d.log.warn('the browser profile could not be read or mended')
      return !none
    }
  }

  private async endChild(): Promise<void> {
    const child = this.child
    const url = this.running?.child ? this.running.url : null
    this.set(null)
    if (!child) return
    const ended = this.exited
    const within = () =>
      new Promise<boolean>((resolve) => {
        const timer = this.d.clock.setTimeout(() => resolve(false), CLOSE_MS)
        void ended.then(() => {
          this.d.clock.clearTimeout(timer)
          resolve(true)
        })
      })
    const gone = within()
    if (url) void (this.d.closeBrowser ?? askToClose)(url).catch(() => child.kill('SIGTERM'))
    else child.kill('SIGTERM')
    if (await gone) return
    child.kill('SIGKILL')
    await within()
  }

  /** The address of a browser of ours that holds the profile now, or null. */
  private async leftover(): Promise<string | null> {
    const held = this.lock()
    if (!held || held.host !== (this.d.hostname ?? osHostname)() || !(this.d.pidAlive ?? alive)(held.pid)) return null
    return this.ours(held.pid, (await (this.d.pidCommand ?? commandOf)(held.pid)) ?? '')
  }

  private clear(): void {
    if (this.timer !== null) this.d.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private later(fn: () => void, ms: number): void {
    this.clear()
    if (this.stopped) return
    this.timer = this.d.clock.setTimeout(() => {
      this.timer = null
      fn()
    }, ms)
    ;(this.timer as { unref?: () => void } | null)?.unref?.()
  }

  private retry(): void {
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)] as number
    this.attempt++
    this.later(() => void this.look(), wait)
  }

  private set(running: Running | null): void {
    const was = this.running !== null
    this.running?.permissions?.close()
    this.running = running
    if (running) {
      this.why = null
      this.missing = false
    }
    if (was !== (running !== null)) for (const fn of this.listeners) fn()
  }

  private fail(why: string): void {
    if (this.why !== why) this.d.log.warn('the browser is not running', { why })
    this.why = why
  }

  /** The lock's holder, or null when nobody holds the profile. */
  private lock(): { host: string; pid: number } | null {
    let target: string
    try {
      target = readlinkSync(join(this.d.profileDir, 'SingletonLock'))
    } catch {
      return null
    }
    const m = /^(.*)-(\d+)$/.exec(target)
    const pid = Number(m?.[2])
    return m && pid > 1 && pid <= 0x7fffffff ? { host: m[1] as string, pid } : null
  }

  private async look(): Promise<void> {
    if (this.stopped) return
    try {
      const held = this.lock()
      if (held) {
        if (held.host !== (this.d.hostname ?? osHostname)()) {
          this.closing = null
          this.fail(`A Chrome on ${held.host} is using the Talos browser profile. Quit it there first.`)
          return void this.retry()
        }
        if ((this.d.pidAlive ?? alive)(held.pid)) {
          const cmd = (await (this.d.pidCommand ?? commandOf)(held.pid)) ?? ''
          if (this.stopped) return
          if (await this.takeOver(held.pid, cmd)) return
          if (this.stopped) return
          // a number the system has since given to something else is a stale lock; anything that looks like a browser is not
          if (/chrom/i.test(cmd)) {
            this.fail(
              `Another Chrome (process ${held.pid}) is using the Talos browser profile. Quit it, or have it connect to this browser instead.`,
            )
            return void this.retry()
          }
        }
      }
      this.closing = null
      this.launch()
    } catch (e) {
      this.fail(`Chrome could not be started (${(e as NodeJS.ErrnoException).code ?? 'error'}).`)
      this.retry()
    }
  }

  /** Where the lock's holder listens, when it is a browser an earlier bridge started on this port and profile. */
  private async ours(pid: number, cmd: string): Promise<string | null> {
    const { port, profileDir } = this.d
    const words = ` ${cmd} `
    if (port === 0 || !words.includes(` --remote-debugging-port=${port} `)) return null
    // the folder may hold spaces: it must be followed by the next switch or the end
    const flag = ` --user-data-dir=${profileDir} `
    const at = words.indexOf(flag)
    if (at < 0 || !/^($|-|about:)/.test(words.slice(at + flag.length))) return null
    if (!(await (this.d.listenerPids ?? listenersOn)(port)).includes(pid)) return null
    const url = await (this.d.fetchVersion ?? versionOf)(port)
    return url && LOOPBACK_BROWSER_URL.exec(url)?.[1] === String(port) ? url : null
  }

  // Each grant replaces the whole list. An unknown name rejects the whole call.
  private async grantPermissions(url: string) {
    const cdp = await (this.d.connect ?? connectCdp)(url, { timeoutMs: 3000 }).catch(() => null)
    if (cdp) {
      const copy = 'clipboardSanitizedWrite'
      const signIn = 'storageAccess'
      for (const permissions of [[copy, signIn], [copy], [signIn]]) {
        try {
          await cdp.send('Browser.grantPermissions', { permissions }, undefined, 3000)
          return cdp
        } catch {}
      }
      cdp.close()
    }
    // Both launch and takeover require --deny-permission-prompts.
    if (!this.warnedPermissions) {
      this.warnedPermissions = true
      this.d.log.warn('The browser could not apply permissions. It will still turn down prompts.')
    }
    return null
  }

  private async takeOver(pid: number, cmd: string): Promise<boolean> {
    const closing = this.closing
    if (closing && closing.pid === pid && closing.cmd === cmd) {
      const left = closing.deadline - this.d.clock.now()
      if (left > 0) {
        this.later(() => void this.look(), Math.min(left, CHECK_MS))
        return true
      }
      // The same command still names the port and profile. A closing browser may no longer answer HTTP.
      // One that hangs while quitting may have left the port already: nobody listens, or it does, but never anybody else.
      const listeners = await (this.d.listenerPids ?? listenersOn)(this.d.port)
      const now = await (this.d.pidCommand ?? commandOf)(pid)
      const held = this.lock()
      if (this.stopped || this.closing !== closing) return true
      if (
        held?.pid === pid &&
        held.host === (this.d.hostname ?? osHostname)() &&
        listeners.every((p) => p === pid) &&
        now === cmd
      ) {
        this.closing = null
        if (this.d.killBrowser) this.d.killBrowser(pid)
        else process.kill(pid, 'SIGKILL')
      }
      this.retry()
      return true
    }
    this.closing = null
    const url = await this.ours(pid, cmd)
    if (this.stopped || !url) return false
    if (!` ${cmd} `.includes(' --deny-permission-prompts ')) {
      this.why = 'Talos is restarting its browser.'
      this.closing = { pid, cmd, deadline: this.d.clock.now() + RESTART_CLOSE_MS }
      this.restore = true
      void (this.d.closeBrowser ?? askToClose)(url).catch(() => {})
      this.later(() => void this.look(), 1000)
      return true
    }
    const permissions = await this.grantPermissions(url)
    if (this.stopped) {
      permissions?.close()
      return false
    }
    this.d.log.info('took over the running browser', { pid })
    this.set({ permissions, url, child: null, pid, since: this.d.clock.now() })
    this.later(() => void this.check(), CHECK_MS)
    return true
  }

  /** Whether a taken-over browser is still there (nothing says when a process that is not ours ends). */
  private async check(): Promise<void> {
    const r = this.running
    if (this.stopped || !r || r.child) return
    const here = (this.d.pidAlive ?? alive)(r.pid) && (await (this.d.fetchVersion ?? versionOf)(this.d.port)) === r.url
    if (this.stopped || this.running !== r) return
    if (here) return void this.later(() => void this.check(), CHECK_MS)
    this.ended(r)
  }

  private ended(r: Running | null): void {
    if (r && this.d.clock.now() - r.since >= GOOD_RUN_MS) this.attempt = 0
    this.set(null)
    this.retry()
  }

  private launch(): void {
    const binary = this.d.binary()
    this.missing = !binary
    if (!binary) {
      this.fail("The browser isn't installed on this computer yet.")
      return void this.retry()
    }
    mkdirSync(this.d.profileDir, { recursive: true, mode: 0o700 })
    const rested = existsSync(this.restoreMark)
    const crashed = this.crashed()
    const child = (this.d.spawn ?? spawnChrome)(
      binary,
      chromeArgs(this.d.profileDir, this.d.port, chromeUserAgent(binary), !crashed && (this.restore || rested)),
      chromeEnv(this.d.env ?? process.env),
    )
    if (rested) {
      try {
        unlinkSync(this.restoreMark)
      } catch {}
    }
    this.restore = false // once: a tab that ends the browser must not end every start after it
    this.child = child
    let done: () => void = () => {}
    this.exited = new Promise<void>((r) => {
      done = r
    })
    let said = ''
    let announced = false
    // ended by this keeper: whatever its port answers from here on, it is not the browser
    let givenUp = false
    const giveUp = (why: string) => {
      givenUp = true
      this.fail(why)
      child.kill('SIGKILL')
    }
    this.later(() => {
      if (!announced) return giveUp('Chrome did not start listening. Something else may be using its port.')
      this.d.log.warn('the browser was not accepted', { answer: 'no answer', pid: child.pid })
      giveUp('It is taking too long to start. Talos is trying again.')
    }, START_MS)
    child.onStderr((chunk) => {
      if (announced) return
      said = (said + chunk).slice(-4096)
      const url = /DevTools listening on (\S+)\s/.exec(said)?.[1]
      if (!url) return
      announced = true
      void this.confirm(child, url, () => givenUp, giveUp)
    })
    child.onExit(() => {
      done()
      if (this.child !== child) return
      this.child = null
      if (this.stopped) return void this.set(null)
      this.why ??= 'Chrome ended.'
      this.d.log.warn('the browser ended; starting it again')
      this.ended(this.running)
    })
  }

  /**
   * Our child said where it listens: believed only when it is on this computer and the port's own answer agrees. A different
   * address is refused at once. No answer is not a different one (the first start of a freshly unpacked Chrome is slow): it is
   * asked again until the start limit ends it.
   */
  private async confirm(
    child: ChromeProcess,
    url: string,
    givenUp: () => boolean,
    giveUp: (why: string) => void,
  ): Promise<void> {
    const over = () => this.stopped || this.child !== child || givenUp()
    const port = Number(LOOPBACK_BROWSER_URL.exec(url)?.[1] ?? 0)
    const mine = port > 0 && (this.d.port === 0 || port === this.d.port)
    let answer: string | null = null
    while (mine) {
      answer = await (this.d.fetchVersion ?? versionOf)(port)
      if (over()) return
      if (answer !== null) break
      await new Promise<void>((resolve) => {
        const timer = this.d.clock.setTimeout(resolve, ASK_AGAIN_MS)
        ;(timer as { unref?: () => void } | null)?.unref?.()
      })
      if (over()) return
    }
    if (over()) return
    if (!mine || answer !== url) {
      // which address is never logged: it is the key to a browser
      this.d.log.warn('the browser was not accepted', { answer: 'different address', pid: child.pid })
      return giveUp('Talos could not be sure this was the browser it started, so it closed it. Talos is trying again.')
    }
    this.clear()
    const permissions = await this.grantPermissions(url)
    if (over()) return permissions?.close()
    this.d.log.info('the browser is running', { pid: child.pid })
    this.set({ permissions, url, child, pid: child.pid ?? 0, since: this.d.clock.now() })
  }
}
