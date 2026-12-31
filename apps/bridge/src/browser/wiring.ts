// Builds the browser panel for a live main bridge (bridge.ts): the keeper of Chrome (chrome.ts) and the stream (view.ts). Only the bridge in the default Talos folder of a Mac runs a browser by
// itself: a bridge in any other folder (a test, a sandbox) must not take the owner's port or profile, so it runs one only when
// TALOS_APP_BROWSER_CHROME names a binary, and then in a profile of its own folder, on a free port Chrome picks.
// `TALOS_APP_BROWSER_CHROME=off` turns it off, and closes the browser an earlier bridge left running.
import { lstatSync } from 'node:fs'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realClock } from '../clock.ts'
import { type BridgeEnv, defaultHome } from '../config.ts'
import type { BridgeContext } from '../context.ts'
import { agentDirFromEnv } from '../last-good.ts'
import { createLogger } from '../log.ts'
import { ownerIsAsked, sessionAsks } from '../memory-rest.ts'
import { allQuiet, sessionWorks } from '../session-activity.ts'
import { connectCdp } from './cdp.ts'
import { BROWSER_PORT, ChromeKeeper } from './chrome.ts'
import { findChromeForTesting } from './find-chrome.ts'
import { ChromeImportCards, type ChromeImportSeams } from './import-cards.ts'
import { BrowserInstaller, installTarget } from './install.ts'
import { addBrowserTool, connectedByHand } from './tool.ts'
import { type BrowserDeps, BrowserService } from './view.ts'

/** What the wiring needs of the keeper (a test hands in its own). */
export type ChromeLike = BrowserDeps['chrome'] & {
  start(): void
  stop(): Promise<void>
  /** Ends the browser politely and stops keeping it, until `start`. */
  close?(restoreTabs: boolean): Promise<void>
  onChange(fn: () => void): void
}

/** From the last viewer or tool leaving until Chrome rests. Only another request starts it again. */
export const BROWSER_REST_MS = 15 * 60_000
/** The same on a Mac with more than 16 GB, where the memory is not missed. */
export const BROWSER_REST_ROOMY_MS = 2 * 60 * 60_000

export type BrowserWiringOptions = {
  /** Test seam: the browser's keeper (a real Chrome in production). */
  keeper?: ChromeLike
  /** Test seam: what installs the browser (the Mac's own installer by default). */
  installer?: NonNullable<BrowserDeps['installer']>
  /** Test seam: another Chrome folder and a keychain of the test's own for the login import. */
  chromeImport?: ChromeImportSeams
  /** Test seam: runs when the browser is up, in place of entering the agent's browser tools. */
  whenUp?: () => void
  /** Test seam: this computer's memory. */
  memoryBytes?: number
}

/** Where Chrome is, which profile and which DevTools port it gets, or null when this bridge runs no browser. */
export function browserPlace(
  env: Pick<BridgeEnv, 'home' | 'userHome' | 'testRoot' | 'browserChrome'>,
  platform: string = process.platform,
  home: string = defaultHome(),
): { binary: () => string | null; profileDir: string; port: number; browsersDir?: string } | null {
  const named = env.browserChrome
  if (named === 'off') return null
  const own = env.home === home && !env.testRoot
  if (!named && (!own || platform !== 'darwin')) return null
  return {
    binary: () => named ?? findChromeForTesting(env.userHome),
    // the profile the agent's browser tools have used all along, beside the app's folder
    profileDir: own ? join(env.home, '..', 'browser', 'profile') : join(env.home, 'browser', 'profile'),
    port: own ? BROWSER_PORT : 0,
    // where an install would put Chrome for Testing: only when it is the one this bridge looks for (not a binary the owner named)
    ...(named ? {} : { browsersDir: join(env.userHome, 'Library', 'Application Support', 'Talos', 'browsers') }),
  }
}

/** Switched off: the browser the bridge of this folder left running, if any, is closed. */
export async function closeSwitchedOff(
  env: Parameters<typeof browserPlace>[0],
  keeper: (place: NonNullable<ReturnType<typeof browserPlace>>) => { close(): Promise<void> },
  platform: string = process.platform,
  home: string = defaultHome(),
): Promise<void> {
  if (env.browserChrome !== 'off') return
  const place = browserPlace({ ...env, browserChrome: undefined }, platform, home)
  // a port Chrome picked is never left running
  if (place && place.port !== 0) await keeper(place).close()
}

/**
 * The agent is on another Mac now: closes the browser it left running here. Asked once the bridge that keeps it has ended, or that one would
 * start it again. Only a browser with this home's port and profile on its command line, which listens there itself, is asked to close.
 */
export async function closeLeftBrowser(env: BridgeEnv): Promise<void> {
  const place = browserPlace(env)
  if (!place || place.port === 0) return
  const { browsersDir: _, ...at } = place
  await new ChromeKeeper({ clock: realClock, log: createLogger(env.home), ...at }).close()
}

export function createBrowserService(
  ctx: BridgeContext,
  env: BridgeEnv,
  o: BrowserWiringOptions | undefined,
): BrowserService | undefined {
  let keeper = o?.keeper
  let installer = o?.installer
  let whenUp = o?.whenUp
  let leftover = false
  // a tool the owner connected by hand needs the browser up at all times: it can't ask for it
  let always = false
  if (!keeper) {
    const make = ({ browsersDir: _, ...at }: NonNullable<ReturnType<typeof browserPlace>>) =>
      new ChromeKeeper({ clock: ctx.clock, log: ctx.log, ...at })
    const place = browserPlace(env)
    if (!place) {
      void closeSwitchedOff(env, make).catch(() => ctx.log.warn('the switched-off browser could not be closed'))
      return undefined
    }
    keeper = make(place)
    // only the browser on the fixed port: the tools connect there and nowhere else
    if (place.port === BROWSER_PORT) {
      // SingletonLock is a link to a host and pid, so following the link would miss it.
      try {
        leftover = lstatSync(join(place.profileDir, 'SingletonLock')).isSymbolicLink()
      } catch {}
      const at = { home: env.home, userHome: env.userHome, env: process.env, agentDir: agentDirFromEnv(process.env) }
      try {
        always = connectedByHand(at)
      } catch {
        always = true
      }
      whenUp ??= () => {
        const bridgeDir = fileURLToPath(new URL('../..', import.meta.url))
        try {
          const did = addBrowserTool({ ...at, bridgeDir })
          if (did !== 'skipped') ctx.log.info('browser tools', { result: did })
        } catch {
          ctx.log.warn('the browser tools could not be added')
        }
      }
      // The agent must have the tools before the first call, even if nobody opens the panel.
      if (place.binary()) whenUp()
    }
    const target = installTarget(process.platform, process.arch)
    if (place.browsersDir && target)
      installer = new BrowserInstaller({ clock: ctx.clock, log: ctx.log, cacheDir: place.browsersDir, target })
  }
  const chrome = keeper
  let started = false
  let stopped = false
  let idleTimer: unknown = null
  const restMs = (o?.memoryBytes ?? totalmem()) > 16 * 2 ** 30 ? BROWSER_REST_ROOMY_MS : BROWSER_REST_MS
  // The sessions that used the browser since it last rested (null: Main). Undefined: an earlier bridge ran it, so it may be any.
  let users: Set<string | null> | undefined = leftover ? undefined : new Set()
  /** One of them still works, or a card of its conversation waits: a page left half filled in must be there afterwards. */
  const inUse = () =>
    users ? [...users].some((u) => sessionWorks(ctx, u) || sessionAsks(ctx, u)) : ownerIsAsked(ctx) || !allQuiet(ctx)
  const idle = () => {
    ctx.clock.clearTimeout(idleTimer)
    if (stopped || always || (!started && !leftover) || service.viewCount()) return
    idleTimer = ctx.clock.setTimeout(() => {
      void service.rest().then((closed) => {
        if (!closed) idle()
      })
    }, restMs)
    ;(idleTimer as { unref?: () => void } | null)?.unref?.()
  }
  const service: BrowserService = new BrowserService({
    clock: ctx.clock,
    log: ctx.log,
    send: (frame) => ctx.transport.sendEphemeral(frame),
    chrome,
    ...(installer ? { installer } : {}),
    connect: (url) => connectCdp(url, { clock: ctx.clock }),
    deviceOk: (id) => ctx.devices.pinnedKey(id) !== undefined,
    rest: async () => {
      if (!chrome.close || (!started && !leftover) || inUse()) return false
      started = false
      leftover = false
      users = new Set()
      ctx.clock.clearTimeout(idleTimer)
      await chrome.close(true)
      return true
    },
    idle,
    usedBy: (thread) => void users?.add(thread || null),
    wake: () => {
      if (!started) {
        started = true
        chrome.start()
      }
      idle()
    },
    dispose: async () => {
      stopped = true
      ctx.clock.clearTimeout(idleTimer)
      ctx.chromeImport?.closeAll()
      await chrome.stop()
    },
  })
  ctx.chromeImport = new ChromeImportCards(ctx, o?.chromeImport)
  chrome.onChange(() => {
    service.chromeChanged()
    if (chrome.reachable) whenUp?.()
  })
  if (always) service.start()
  else if (leftover) idle()
  return service
}
