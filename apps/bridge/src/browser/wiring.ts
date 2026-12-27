// Builds the browser panel for a live main bridge (bridge.ts): the keeper of Chrome (chrome.ts) and the stream (view.ts). Only the bridge in the default Talos folder of a Mac runs a browser by
// itself: a bridge in any other folder (a test, a sandbox) must not take the owner's port or profile, so it runs one only when
// TALOS_APP_BROWSER_CHROME names a binary, and then in a profile of its own folder, on a free port Chrome picks.
// `TALOS_APP_BROWSER_CHROME=off` turns it off, and closes the browser an earlier bridge left running.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realClock } from '../clock.ts'
import { type BridgeEnv, defaultHome } from '../config.ts'
import type { BridgeContext } from '../context.ts'
import { agentDirFromEnv } from '../last-good.ts'
import { createLogger } from '../log.ts'
import { connectCdp } from './cdp.ts'
import { BROWSER_PORT, ChromeKeeper } from './chrome.ts'
import { findChromeForTesting } from './find-chrome.ts'
import { ChromeImportCards, type ChromeImportSeams } from './import-cards.ts'
import { BrowserInstaller, installTarget } from './install.ts'
import { addBrowserTool } from './tool.ts'
import { type BrowserDeps, BrowserService } from './view.ts'

/** What the wiring needs of the keeper (a test hands in its own). */
export type ChromeLike = {
  readonly reachable: boolean
  readonly wsUrl: string | null
  /** Why there is no browser, in plain words. */
  readonly reason?: string | null
  /** There is no browser on this computer to start. */
  readonly notInstalled?: boolean
  /** Look for the browser now (it was just installed). */
  recheck?(): void
  start(): void
  stop(): Promise<void>
  /** Ends the browser politely and stops keeping it, until `start`. */
  close?(): Promise<void>
  onChange(fn: () => void): void
}

/** How long a browser closed to free memory stays closed: the wait before an update and the update itself. */
export const BROWSER_REST_MS = 30 * 60_000

export type BrowserWiringOptions = {
  /** Test seam: the browser's keeper (a real Chrome in production). */
  keeper?: ChromeLike
  /** Test seam: what installs the browser (the Mac's own installer by default). */
  installer?: NonNullable<BrowserDeps['installer']>
  /** Test seam: another Chrome folder and a keychain of the test's own for the login import. */
  chromeImport?: ChromeImportSeams
  /** Test seam: runs when the browser is up, in place of entering the agent's browser tools. */
  whenUp?: () => void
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
    if (place.port === BROWSER_PORT)
      whenUp ??= () => {
        const bridgeDir = fileURLToPath(new URL('../..', import.meta.url))
        const at = { home: env.home, userHome: env.userHome, env: process.env, bridgeDir }
        try {
          const did = addBrowserTool({ ...at, agentDir: agentDirFromEnv(process.env) })
          if (did !== 'skipped') ctx.log.info('browser tools', { result: did })
        } catch {
          ctx.log.warn('the browser tools could not be added')
        }
      }
    const target = installTarget(process.platform, process.arch)
    if (place.browsersDir && target)
      installer = new BrowserInstaller({ clock: ctx.clock, log: ctx.log, cacheDir: place.browsersDir, target })
  }
  const chrome = keeper
  let resting: unknown = null
  const wake = (): boolean => {
    if (resting === null) return false
    ctx.clock.clearTimeout(resting)
    resting = null
    chrome.start()
    return true
  }
  const service = new BrowserService({
    clock: ctx.clock,
    log: ctx.log,
    send: (frame) => ctx.transport.sendEphemeral(frame),
    chrome,
    ...(installer ? { installer } : {}),
    connect: (url) => connectCdp(url, { clock: ctx.clock }),
    deviceOk: (id) => ctx.devices.pinnedKey(id) !== undefined,
    rest: async () => {
      if (!chrome.close) return false
      if (resting !== null) ctx.clock.clearTimeout(resting)
      resting = ctx.clock.setTimeout(wake, BROWSER_REST_MS)
      ;(resting as { unref?: () => void } | null)?.unref?.()
      await chrome.close()
      return true
    },
    wake,
    dispose: () => {
      if (resting !== null) ctx.clock.clearTimeout(resting)
      resting = null
      ctx.chromeImport?.closeAll()
      return chrome.stop()
    },
  })
  ctx.chromeImport = new ChromeImportCards(ctx, o?.chromeImport)
  chrome.onChange(() => {
    service.chromeChanged()
    if (chrome.reachable) whenUp?.()
  })
  chrome.start()
  return service
}
