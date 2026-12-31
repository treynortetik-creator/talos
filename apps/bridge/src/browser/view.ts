// The Mac's side of the browser panel (docs/PROTOCOL.md, "The browser stream"). Each view has its own DevTools session on the tab
// in front, with its own screencast sized for that page; the views share one connection, opened for the first and closed after the
// last. Pictures are kept in memory only, and never more than one per view waits to be sent.
//
// Credit and pace: a view is sent at most three unacked pictures (512 KiB), at most twelve a second. While it cannot be sent one,
// only the newest is held, as Chrome wrote it; the one it replaces is dropped. Chrome is told a picture was taken
// (`Page.screencastFrameAck`) when it is sent, and a dropped one at the next pace slot, not at once: it stops after three untold
// ones, which keeps it near the pace instead of drawing sixty a second. What it paints while stopped it throws away, so when
// no new picture follows such a stop the screencast starts again, and the last picture the page gets is the current one. A
// picture too big for a frame is dropped and the screencast starts again at a lower quality.
//
// The tab in front: the browser is shared, and the agent opens and switches tabs. The agent's browser library makes every page it
// drives believe it is in front, and Chrome sends no event for a switch or for a title a script sets, so while a view is open the
// tab strip is read twice a second (and at once on a new tab or an out-of-sight notice). Which tab is in front is the strip's
// word (`embedderData.tabActive` of a `tab` target); the page inside that target is learnt once, by attaching to it.
//
// The frames that open and close a view and carry input were verified by the caller (inbound-browser.ts): signature, pinned
// device, freshness, and an id never seen. Here input is taken only from the opening device and only as the very next n.
import {
  BROWSER_JPEG_MAX_BYTES,
  BROWSER_MAX_OPEN,
  BROWSER_OPEN_MAX_AGE_MS,
  BROWSER_REASON_MAX,
  BROWSER_SHOWN_URL_MAX,
  BROWSER_TABS_MAX,
  BROWSER_TITLE_MAX,
  BROWSER_WINDOW_BYTES,
  BROWSER_WINDOW_FRAMES,
  type BrowserClosedWhy,
  type BrowserEventT,
  type Frame,
  MAX_FRAME_BYTES,
  newUlid,
} from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import type { Logger } from '../log.ts'
import type { Cdp, CdpEvent } from './cdp.ts'
import { applyInput, BUTTON_BITS, type Geometry, type Pointer, releaseButtons } from './input.ts'
import { InstallError, NOT_INSTALLED_ON_MAC } from './install.ts'
import { jpegSize, pointAt } from './point.ts'

export const QUALITY = 60
const QUALITY_STEP = 15
const QUALITY_MIN = 15
/** A view is sent at most this many pictures a second. */
export const BROWSER_MAX_FPS = 12
const FRAME_GAP_MS = 1000 / BROWSER_MAX_FPS
/** How long a page may stay quiet after Chrome was stopped before it is asked for its picture again. */
export const BROWSER_SETTLE_MS = 250
/** A view whose pictures have gone unacked this long is ended (`lag`): nobody is drawing them. */
export const BROWSER_STALL_MS = 2 * 60_000
/** A view that has been told nothing by now is refused: before the relay's own limit (30 s) gives its open up. */
export const BROWSER_ANSWER_MS = 20_000
/** The owner's close waits this long for the inputs already received (a key-up sent just before it) to be carried out. */
export const BROWSER_CLOSE_WAIT_MS = 1000
const DEVICE_CHECK_MS = 1000
/** How often the tab strip is read while a view is open. */
export const BROWSER_LOOK_MS = 500
/** After an install, how long the keeper has to start the new browser before the view gives up. */
export const BROWSER_LAUNCH_WAIT_MS = 30_000
const GONE_MAX = 1000
/** The address cut this short when a full list of long ones would not fit a frame. */
const TAB_URL_SHORT = 256

export type BrowserDeps = {
  clock: Clock
  log: Logger
  /** Sends a frame to the relay without storing it; false when the relay is not connected. */
  send(frame: Frame): boolean
  /** The browser, as its keeper (chrome.ts) knows it. */
  chrome: {
    readonly reachable: boolean
    readonly wsUrl: string | null
    readonly reason?: string | null
    /** There is no browser on this computer to start. */
    readonly notInstalled?: boolean
    /** Look for the browser now (it was just installed). */
    recheck?(): void
  }
  /** Installs the browser when it is missing; absent on a bridge that cannot (not a Mac, or a Chrome the owner named). */
  installer?: {
    /** About how many megabytes the install downloads; null when this computer cannot install it. */
    readonly installableMb: number | null
    subscribe(fn: (pct: number) => void): () => void
    install(): Promise<void>
  }
  connect(wsUrl: string): Promise<Cdp>
  /** Is this device still pinned and not revoked? Asked now and then while its views are open. Absent: always. */
  deviceOk?(deviceId: string): boolean
  /** Ends what keeps the browser running, when the bridge stops. */
  dispose?(): Promise<void>
  /** Closes the browser until the next request. */
  rest?(): Promise<boolean>
  wake?(): void
  idle?(): void
  /** A tool call of this thread's session, or of Main's (empty): that agent may still need its open pages. */
  usedBy?(thread: string): void
}

type Tab = { url: string; title: string }
type DrawnGeometry = Geometry & { url: string; seq: number }
function sameDevice(g: Geometry, other: Picture['metadata']) {
  return g.deviceWidth === other.deviceWidth && g.deviceHeight === other.deviceHeight && g.offsetTop === other.offsetTop
}
function samePage(g: DrawnGeometry | null, other: DrawnGeometry | null) {
  return (
    g &&
    other &&
    other.tabId === g.tabId &&
    other.url === g.url &&
    other.w === g.w &&
    other.h === g.h &&
    sameDevice(g, other)
  )
}
/** The newest picture waiting, as Chrome sent it. `cast` is which start of the screencast it came from. */
type Held = { picture: Picture; bytes: number; cast: number; tabId: string }
type View = {
  viewId: string
  deviceId: string
  maxW: number
  maxH: number
  closed: boolean
  /** The first look at the tabs has been asked for: from here a change in the browser makes the view look again. */
  started: boolean
  /** A look is waiting its turn: more changes need no second one. */
  looking: boolean
  /** The tab shown, and this view's session on it (null while it moves). */
  tabId: string | null
  session: string | null
  quality: number
  /** The screencast is starting again: pictures of the old one start it no further. */
  restarting: boolean
  /** Counts the screencast's starts: an answer owed to an earlier one is owed no more. */
  cast: number
  /** Pictures Chrome sent that it has not been answered for. */
  untold: number
  /** Dropped pictures still to be answered, and when the last answers went. */
  owed: Held[]
  toldAt: number
  /** The wait for a picture after Chrome was stopped. */
  settle: unknown
  /** Moves between tabs run one at a time. */
  chain: Promise<void>
  /** The owner's inputs, one after the other. */
  inputs: Promise<void>
  /** Tab choices among them that have not been carried out yet. */
  tabOps: number
  /** Picks waiting for an answer, including those still in the input queue. */
  pointOps: number
  keys: Set<string>
  /** First drawn frame since the tab, URL or picture geometry changed. */
  sameSince: number
  /** The owner's close was received: no new input is taken, and the view ends when the inputs received before it are done. */
  closing: boolean
  closeWait: unknown
  held: Held | null
  afterPicture?: (() => void) | undefined
  inflight: Array<{ seq: number; bytes: number; geometry: DrawnGeometry }>
  seq: number
  sentAt: number
  pace: unknown
  stall: unknown
  /** The limit on the first word to the page; null once it has been said or the view has ended. */
  answer: unknown
  /** The newest picture the page has said it drew: what its input is aimed at. */
  geometry: DrawnGeometry | null
  /** The tab shown is no longer the one in front, and the view has not moved yet. */
  behind: boolean
  lastN: number
  pointer: Pointer
  tabsSaid: string
}

const env = (clock: Clock) => ({ v: 1 as const, id: newUlid(), ts: new Date(clock.now()).toISOString() })

/** Text cut to at most `max` UTF-8 bytes (and so at most `max` characters), never in the middle of one. */
function clip(s: string, max: number): string {
  const clean = s.slice(0, max).replace(/\p{Cc}/gu, ' ')
  if (Buffer.byteLength(clean) <= max) return clean
  let out = ''
  let bytes = 0
  for (const ch of clean) {
    bytes += Buffer.byteLength(ch)
    if (bytes > max) break
    out += ch
  }
  return out
}

export class BrowserService {
  private views = new Map<string, View>()
  private cdp: Cdp | null = null
  private connecting: Promise<Cdp> | null = null
  /** The open pages, oldest first. */
  private tabs = new Map<string, Tab>()
  /** The page in the tab strip's front tab, and every page that is in front of a window of its own. */
  private inFront: string | undefined
  private active = new Set<string>()
  /** The page inside each `tab` target, once learnt. */
  private pageOf = new Map<string, string>()
  /** While a tab target is being asked for its page: the session asking, and the answer. */
  private asking = new Map<string, string | undefined>()
  private looks: unknown = null
  /** Views whose page left before their open was handled (see TermService.gone). */
  private gone = new Map<string, number>()
  private stopped = false
  private closing: Promise<boolean> | null = null
  private rested = false
  private users = 0
  /** Views waiting for the browser to come up after an install. */
  private upWaiters: Array<(up: boolean) => void> = []
  private lastDeviceCheck = Number.NEGATIVE_INFINITY

  constructor(private readonly d: BrowserDeps) {}

  viewCount(): number {
    return this.views.size
  }

  // ---- frames from the page (verified by the caller) ---------------------------------------------------------------

  async open(
    frame: { view_id: string; max_w: number; max_h: number; install?: true },
    deviceId: string,
  ): Promise<void> {
    const viewId = frame.view_id
    if (this.stopped) return void this.sendClosed(viewId, 'ended')
    const left = this.gone.get(viewId)
    if (left !== undefined && this.d.clock.now() - left <= BROWSER_OPEN_MAX_AGE_MS)
      return void this.sendClosed(viewId, 'refused')
    const same = this.views.get(viewId)
    if (same) {
      // the answer makes the relay drop this id, so the view that holds it ends too: relay and Mac stay in step
      this.d.log.security('browser open repeats a view id in use', { view_id: viewId })
      return void this.closeView(same, 'refused', true)
    }
    // a view whose owner has closed it is leaving: it does not hold a place against the limit
    if ([...this.views.values()].filter((v) => !v.closing).length >= BROWSER_MAX_OPEN)
      return void this.sendClosed(viewId, 'refused')
    // Reserve the view before waiting for Chrome so a close or revoke can still reach it.
    const view: View = {
      viewId,
      deviceId,
      maxW: frame.max_w,
      maxH: frame.max_h,
      closed: false,
      started: false,
      looking: false,
      tabId: null,
      session: null,
      quality: QUALITY,
      restarting: false,
      cast: 0,
      untold: 0,
      owed: [],
      toldAt: Number.NEGATIVE_INFINITY,
      settle: null,
      chain: Promise.resolve(),
      inputs: Promise.resolve(),
      tabOps: 0,
      pointOps: 0,
      keys: new Set(),
      sameSince: 0,
      closing: false,
      closeWait: null,
      held: null,
      inflight: [],
      seq: 0,
      sentAt: Number.NEGATIVE_INFINITY,
      pace: null,
      stall: null,
      answer: null,
      geometry: null,
      behind: false,
      lastN: 0,
      pointer: { buttons: 0, x: 0, y: 0 },
      tabsSaid: '',
    }
    this.views.set(viewId, view)
    // a browser that is starting, or up and wedged, must not outlast the relay's own limit
    const answerInTime = () => {
      view.answer = this.d.clock.setTimeout(() => {
        this.d.log.warn('the browser did not answer in time; view refused', { view_id: viewId })
        this.closeView(view, 'refused', true, this.d.chrome.reachable ? undefined : this.whyDown())
      }, BROWSER_ANSWER_MS)
    }
    answerInTime()
    if (this.d.wake && (!this.d.chrome.reachable || this.closing)) await this.ready()
    if (view.closed || view.closing) return
    if (!this.d.chrome.reachable) {
      this.answered(view)
      const mb = this.installableMb()
      if (frame.install !== true || mb === null)
        return void this.closeView(view, 'refused', true, this.whyDown(), mb ?? undefined)
      const failed = await this.installFor(view)
      if (view.closed) return void this.release()
      if (failed) return void this.closeView(view, 'refused', true, failed.reason, failed.mb)
      answerInTime()
    }
    try {
      await this.connect()
      if (view.closed) return void this.release()
      view.started = true
      await this.follow(view)
    } catch {
      this.d.log.warn('browser view could not be opened', { view_id: viewId })
    }
    if (view.closed) return void this.release()
    if (!view.session) return void this.closeView(view, 'ended', true)
    this.d.log.info('browser view opened', { view_id: viewId, device_id: deviceId })
  }

  /** The owner closed the view: answered `ended`, so the relay lets go of the id. */
  close(viewId: string, deviceId: string): void {
    const v = this.views.get(viewId)
    if (!v) return
    if (v.deviceId !== deviceId)
      return void this.d.log.security('browser close from another device', { view_id: viewId })
    if (v.closing) return
    // The inputs already received are carried out first (the key-ups sent just before the close), but not for ever: a Chrome that
    // does not answer holds the close for BROWSER_CLOSE_WAIT_MS. A revoke, a viewer gone and a stop do not wait.
    v.closing = true
    const end = () => this.closeView(v, 'ended', true)
    v.closeWait = this.d.clock.setTimeout(end, BROWSER_CLOSE_WAIT_MS)
    void v.inputs.then(end)
  }

  /**
   * `browser.input`, after the caller verified it. Taken only on an open view, from the device that opened it, as the very next
   * n. An older or repeated n does nothing. A skipped one ends the view: nothing is acked, so a page that went on typing would
   * otherwise be typing into nothing.
   */
  input(frame: { view_id: string; n: number; ev: BrowserEventT }, deviceId: string): void {
    const v = this.views.get(frame.view_id)
    if (!v) return
    if (v.deviceId !== deviceId)
      return void this.d.log.security('browser input from another device', { view_id: v.viewId })
    if (v.closing) return
    if (frame.n <= v.lastN) return
    if (frame.n !== v.lastN + 1) {
      this.d.log.warn('browser input skipped a number; view closed', { view_id: v.viewId })
      return void this.closeView(v, 'refused', true)
    }
    // taken now, whatever happens to it: it is never carried out a second time
    v.lastN = frame.n
    this.sweepDevices()
    // Consume page input received during a pick here so it cannot run after the answer.
    const duringPick = v.pointOps > 0
    if (frame.ev.type === 'point') v.pointOps++
    else if (
      duringPick &&
      (['click', 'down', 'move', 'wheel', 'text'].includes(frame.ev.type) || (frame.ev.type === 'key' && frame.ev.down))
    )
      return
    // One at a time. What the owner saw (the picture an input is aimed at) is read now; which tab the view is on is read when the
    // input's turn comes, so two quick Backs go back twice. An input sent after a tab choice waits for the move and reads the view
    // as it is then, not the picture of the tab being left.
    const afterTab = v.tabOps > 0
    const saw = { geometry: v.geometry, behind: v.behind }
    const chooses = frame.ev.type === 'tab'
    if (chooses) v.tabOps++
    v.inputs = v.inputs.then(async () => {
      try {
        const cdp = this.cdp
        if (v.closed || !cdp || (!v.session && !chooses)) return
        const target = {
          sessionId: v.session ?? '',
          tabId: v.tabId ?? '',
          geometry: afterTab ? v.geometry : saw.geometry,
          behind: afterTab ? v.behind : saw.behind,
          pointer: v.pointer,
          isPage: (id: string) => this.tabs.has(id),
        }
        if (frame.ev.type === 'point') {
          const { request, seq, x, y } = frame.ev
          const g = saw.geometry
          const url = g?.url
          const current = () =>
            !v.closed &&
            !v.closing &&
            !v.behind &&
            v.session === target.sessionId &&
            v.tabId === target.tabId &&
            g?.tabId === target.tabId &&
            seq >= v.sameSince &&
            samePage(g, v.geometry) &&
            (!v.held || sameDevice(g, v.held.picture.metadata)) &&
            v.inflight.every((f) => samePage(g, f.geometry)) &&
            this.tabs.get(target.tabId)?.url === url
          // A newer frame may be acknowledged while the signed input is in transit.
          let answer: { ready?: number } | Awaited<ReturnType<typeof pointAt>>
          if (g && seq <= g.seq && !saw.behind && !afterTab && url && current()) {
            if (frame.ev.prepare) {
              answer = await this.preparePoint(cdp, v, target.sessionId).catch(() => undefined)
            } else {
              answer = await pointAt(cdp, target.sessionId, g, url, x, y, frame.ev.take === true).catch(() => undefined)
            }
          }
          if (!v.closed)
            this.d.send({
              ...env(this.d.clock),
              type: 'browser.tabs',
              view_id: v.viewId,
              tabs: [],
              point: { request, ...(current() ? answer : {}) },
            })
          return
        }
        // Check after earlier queued presses have actually reached this tab.
        const ev = frame.ev
        if (ev.type === 'up' && !(v.pointer.buttons & BUTTON_BITS[ev.button])) return
        if (ev.type === 'key') {
          if (!ev.down && !v.keys.has(ev.code)) return
          if (!target.behind && target.geometry?.tabId === target.tabId) {
            if (ev.down) {
              if (v.keys.size >= 256 && !v.keys.has(ev.code)) return
              v.keys.add(ev.code)
            } else v.keys.delete(ev.code)
          }
        }
        const { show } = await applyInput(cdp, target, frame.ev)
        if (show) await this.follow(v, show)
      } catch {
        this.d.log.warn('browser input failed', { view_id: v.viewId, type: frame.ev.type })
      } finally {
        if (chooses) v.tabOps--
        if (frame.ev.type === 'point') v.pointOps--
      }
    })
  }

  /** The credit: the page has drawn up to `upto`. */
  ack(viewId: string, upto: number): void {
    const v = this.views.get(viewId)
    if (!v) return
    this.sweepDevices()
    if (v.closed) return
    const drawn = v.inflight.filter((f) => f.seq <= upto).at(-1)
    if (drawn) {
      if (!samePage(v.geometry, drawn.geometry)) v.sameSince = drawn.seq
      v.geometry = drawn.geometry
      v.inflight = v.inflight.filter((f) => f.seq > upto)
      this.watchStall(v, true)
    }
    this.pump(v)
  }

  /** The relay says the viewer's connection closed: nobody is there. Not answered. */
  viewerGone(viewId: string): void {
    const now = this.d.clock.now()
    for (const [id, at] of this.gone) if (now - at > BROWSER_OPEN_MAX_AGE_MS) this.gone.delete(id)
    while (this.gone.size >= GONE_MAX) this.gone.delete(this.gone.keys().next().value as string)
    this.gone.set(viewId, now)
    const v = this.views.get(viewId)
    if (v) this.closeView(v, 'ended', false)
  }

  /** A device was revoked: its views end at once, and each page is told. */
  endDevice(deviceId: string): void {
    for (const v of [...this.views.values()]) if (v.deviceId === deviceId) this.closeView(v, 'refused', true)
  }

  /** Every view ends. New ones may open later. */
  endAll(why: BrowserClosedWhy, tell: boolean): void {
    for (const v of [...this.views.values()]) this.closeView(v, why, tell)
    this.release()
  }

  /** The keeper's word that the browser came or went. */
  chromeChanged(): void {
    if (this.d.chrome.reachable) {
      for (const up of this.upWaiters.splice(0)) up(true)
      return
    }
    for (const v of [...this.views.values()])
      this.closeView(v, 'ended', true, this.whyDown(), this.installableMb() ?? undefined)
    this.release()
  }

  /** How many megabytes an install would download, when the browser is missing and this Mac can install it. */
  private installableMb(): number | null {
    return this.d.chrome.notInstalled === true ? (this.d.installer?.installableMb ?? null) : null
  }

  /** Why there is no browser, in plain words: the keeper's, or that it can be installed. */
  private whyDown(): string {
    if (this.installableMb() !== null) return NOT_INSTALLED_ON_MAC
    return clip(this.d.chrome.reason || 'It is still starting. Try again in a moment.', BROWSER_REASON_MAX)
  }

  /** Installs the browser for a view (a second view joins the install running), tells the page how far it has got, and waits for the
   *  keeper to start it. Null when the browser is up; else why not. */
  private async installFor(v: View): Promise<{ reason: string; mb?: number } | null> {
    const installer = this.d.installer
    if (!installer) return { reason: this.whyDown() }
    const off = installer.subscribe((pct) => {
      if (!v.closed) this.d.send({ ...env(this.d.clock), type: 'browser.install', view_id: v.viewId, pct })
    })
    try {
      await installer.install()
    } catch (e) {
      const said = e instanceof InstallError ? e.message : "Couldn't install the browser."
      return { reason: clip(said, BROWSER_REASON_MAX), mb: installer.installableMb ?? undefined }
    } finally {
      off()
    }
    // installed: the keeper looks now, whether or not this view is still wanted
    this.d.chrome.recheck?.()
    if (v.closed) return null
    if (await this.chromeUp()) return null
    return v.closed ? null : { reason: this.whyDown(), mb: this.installableMb() ?? undefined }
  }

  /** Resolves true when the browser is up, false when the keeper has not started it in time or the bridge stops. */
  private chromeUp(): Promise<boolean> {
    if (this.d.chrome.reachable) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = (up: boolean) => {
        this.d.clock.clearTimeout(timer)
        this.upWaiters = this.upWaiters.filter((w) => w !== done)
        resolve(up)
      }
      const timer = this.d.clock.setTimeout(() => done(false), BROWSER_LAUNCH_WAIT_MS)
      this.upWaiters.push(done)
    })
  }

  /** A request racing a rest waits for Chrome to finish saving the profile before restarting it. */
  private async ready(): Promise<boolean> {
    if (this.closing) await this.closing
    if (this.stopped) return false
    this.rested = false
    this.d.wake?.()
    return this.d.chrome.notInstalled ? false : this.chromeUp()
  }

  /** The browser is to be up without a request. */
  start(): void {
    void this.ready()
  }

  /** A tool call or login import keeps Chrome up until the caller releases it, even without a viewer.
   * `thread`: whose tool call it is (empty: Main's); none for the panel and the login import. */
  async acquire(thread?: string): Promise<(() => void) | null> {
    this.users++
    if (thread !== undefined) this.d.usedBy?.(thread)
    let held = true
    const release = () => {
      if (!held) return
      held = false
      this.users--
      this.d.idle?.()
    }
    if (await this.ready().catch(() => false)) return release
    release()
    return null
  }

  async rest(): Promise<boolean> {
    if (this.stopped || this.views.size || this.upWaiters.length || this.users || this.closing || !this.d.rest)
      return false
    this.release()
    this.closing = this.d.rest().catch(() => false)
    try {
      this.rested = await this.closing
      return this.rested
    } finally {
      this.closing = null
    }
  }

  /** An update was put off. Do not start a browser that was never used. */
  wake(): void {
    if (this.rested) void this.ready()
  }

  /** The bridge is stopping: every view ends, each page is told while it still can be, and no new one opens. */
  stopAll(): void {
    this.stopped = true
    for (const up of this.upWaiters.splice(0)) up(false)
    this.endAll('ended', true)
  }

  async dispose(): Promise<void> {
    this.stopAll()
    if (this.closing) await this.closing
    await this.d.dispose?.()
  }

  /** A connection of its own to the browser, for one job (the caller closes it): the cookie import. */
  async openConnection(): Promise<Cdp> {
    const done = await this.acquire()
    if (!done) throw new Error('The panel browser is not running.')
    try {
      const url = this.d.chrome.wsUrl
      if (!url || !this.d.chrome.reachable) throw new Error('The panel browser is not running.')
      const cdp = await this.d.connect(url)
      return {
        ...cdp,
        close: () => {
          cdp.close()
          done()
        },
      }
    } catch (e) {
      done()
      throw e
    }
  }

  // ---- the browser connection --------------------------------------------------------------------------------------

  private connect(): Promise<Cdp> {
    if (this.connecting) return this.connecting
    if (this.cdp) return Promise.resolve(this.cdp)
    const url = this.d.chrome.wsUrl
    if (!url) return Promise.reject(new Error('no browser'))
    const connecting = this.d.connect(url).then(async (cdp) => {
      this.cdp = cdp
      cdp.on((e) => this.cdp === cdp && this.onEvent(e))
      cdp.onClose(() => {
        if (this.cdp !== cdp) return
        this.cdp = null
        this.endAll('ended', true)
      })
      await cdp.send('Target.setDiscoverTargets', { discover: true })
      const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets')
      for (const t of targetInfos) this.note(t)
      this.lookLater()
      return cdp
    })
    this.connecting = connecting
    const settled = () => {
      if (this.connecting === connecting) this.connecting = null
    }
    connecting.then(settled, () => {
      settled()
      this.release()
    })
    return connecting
  }

  /** With no view left, the connection closes and what was known of the tabs is forgotten. */
  private release(): void {
    if (this.views.size > 0 || this.connecting) return
    this.cdp?.close()
    this.cdp = null
    this.d.clock.clearTimeout(this.looks)
    this.looks = null
    this.tabs.clear()
    this.pageOf.clear()
    this.active.clear()
    this.inFront = undefined
  }

  /** A command whose answer changes nothing here (an ack, a stop). */
  private tell(method: string, params: Record<string, unknown> = {}, sessionId?: string): void {
    this.cdp?.send(method, params, sessionId).catch(() => {})
  }

  private note(t: TargetInfo): void {
    if (t.type === 'page' && !t.url.startsWith('devtools://')) this.tabs.set(t.targetId, { url: t.url, title: t.title })
    else this.tabs.delete(t.targetId)
  }

  private onEvent(e: CdpEvent): void {
    const p = e.params
    if (e.method === 'Target.attachedToTarget') {
      const info = p.targetInfo as TargetInfo
      if (e.sessionId && this.asking.has(e.sessionId) && info.type === 'page')
        this.asking.set(e.sessionId, info.targetId)
      return
    }
    if (e.method === 'Target.targetCreated' || e.method === 'Target.targetInfoChanged') {
      const info = p.targetInfo as TargetInfo
      this.note(info)
      for (const v of this.views.values()) this.sayTabs(v)
      if (e.method === 'Target.targetCreated' && info.type === 'page') this.lookNow()
      return
    }
    if (e.method === 'Target.detachedFromTarget') {
      // not this side's doing (leave() forgets the session first): the view's tab was taken away
      for (const v of this.views.values())
        if (v.session === p.sessionId) {
          this.lost(v)
          this.lookAgain(v)
        }
      return
    }
    if (e.method === 'Target.targetDestroyed') return void this.closedTab(p.targetId as string)
    if (!e.sessionId) return
    const view = [...this.views.values()].find((v) => v.session === e.sessionId)
    if (!view) return
    if (e.method === 'Page.screencastFrame') this.onPicture(view, p as unknown as Picture)
    else if (e.method === 'Page.screencastVisibilityChanged' && p.visible === false) this.lookNow()
  }

  // ---- which tab ---------------------------------------------------------------------------------------------------

  /** A page is gone, by Chrome's news or by its absence from a reading: a view on it moves on, the others say the list. */
  private closedTab(id: string): void {
    if (!this.tabs.delete(id)) return
    for (const v of this.views.values()) {
      if (v.tabId === id) {
        this.lost(v)
        this.lookAgain(v)
      } else this.sayTabs(v)
    }
  }

  private lookAgain(v: View): void {
    if (v.started && !v.looking) void this.follow(v)
  }

  /** Moves the view to the tab asked for, or to the one in front. */
  private follow(v: View, want?: string): Promise<void> {
    if (want === undefined) v.looking = true
    v.chain = v.chain.then(async () => {
      if (want === undefined) v.looking = false
      try {
        await this.moveTo(v, want)
      } catch {
        this.d.log.warn('browser view could not follow the tab', { view_id: v.viewId })
      }
      if (!v.looking) v.behind = false
      // a view with no tab would sit on its last picture and take no input: ended, so the page knows
      if (!v.session) this.closeView(v, 'ended', true)
    })
    return v.chain
  }

  /**
   * One that cannot be shown is passed over for the next: tabs that are closing are still listed for a moment, and Chrome
   * refuses them. With none left, a blank tab is made, once.
   */
  private async moveTo(v: View, want?: string): Promise<void> {
    const failed = new Set<string>()
    let made = false
    while (!v.closed) {
      let tab = want && this.tabs.has(want) && !failed.has(want) ? want : await this.front(v, failed)
      if (v.closed) return
      if (!tab) {
        if (made) return
        made = true
        const cdp = await this.connect()
        tab = (await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId
        if (!this.tabs.has(tab)) this.tabs.set(tab, { url: 'about:blank', title: '' })
      }
      try {
        // the owner chose this tab: the picture they drew before it no longer says what they mean to type into
        if (tab === want && tab !== v.tabId) v.geometry = null
        if (tab !== v.tabId || !v.session) await this.show(v, tab)
        // gone again already: the tab closed as the view arrived
        if (v.session) return this.sayTabs(v)
      } catch {
        // passed over below
      }
      failed.add(tab)
    }
  }

  /** The page in front; with none to be told, the one already shown, else the newest. */
  private async front(v: View, failed: ReadonlySet<string>): Promise<string | undefined> {
    await this.readStrip()
    const open = [...this.tabs.keys()].reverse().filter((id) => !failed.has(id))
    if (this.inFront && open.includes(this.inFront)) return this.inFront
    return v.tabId && open.includes(v.tabId) ? v.tabId : open[0]
  }

  private lookLater(): void {
    this.d.clock.clearTimeout(this.looks)
    this.looks = this.d.clock.setTimeout(() => this.lookNow(), BROWSER_LOOK_MS)
  }

  /** Reads the strip, then waits for the next look. */
  private lookNow(): void {
    const cdp = this.cdp
    if (!cdp || this.connecting) return
    this.d.clock.clearTimeout(this.looks)
    this.looks = null
    void this.readStrip()
      .catch(() => this.d.log.warn('browser tabs could not be read'))
      .finally(() => {
        if (this.cdp === cdp) this.lookLater()
      })
  }

  /**
   * What Chrome has open now: the pages with their addresses and titles, and which is in front. A front tab that changed
   * moves every view to it; any other change is said in the list of tabs.
   */
  private async readStrip(): Promise<void> {
    const cdp = this.cdp
    if (!cdp) return
    const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets', {
      filter: [{ type: 'page' }, { type: 'tab' }],
    })
    const front: string[] = []
    for (const t of targetInfos) {
      if (t.type !== 'tab' || !t.embedderData?.tabActive) continue
      const page = await this.pageIn(cdp, t.targetId)
      if (page) front.push(page)
    }
    if (this.cdp !== cdp) return
    const pages = targetInfos.filter((t) => t.type === 'page')
    for (const t of pages) this.note(t)
    for (const id of [...this.tabs.keys()]) if (!pages.some((t) => t.targetId === id)) this.closedTab(id)
    // with a window of its own each, several tabs are in front at once: the one that has just come there is followed
    const came = front.filter((id) => !this.active.has(id)).at(-1)
    const was = this.inFront
    this.inFront = came ?? (was && front.includes(was) ? was : front.at(-1))
    this.active = new Set(front)
    for (const v of this.views.values()) {
      if (this.inFront !== was && this.inFront !== v.tabId) {
        if (v.tabId !== null) v.behind = true
        this.lookAgain(v)
      }
      this.sayTabs(v)
    }
  }

  private async pageIn(cdp: Cdp, strip: string): Promise<string | undefined> {
    const known = this.pageOf.get(strip)
    if (known && this.tabs.has(known)) return known
    let session: string | undefined
    try {
      session = (await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: strip, flatten: true }))
        .sessionId
      this.asking.set(session, undefined)
      // Chrome says what is inside before it answers
      await cdp.send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        session,
      )
      const page = this.asking.get(session)
      if (page) this.pageOf.set(strip, page)
      return page
    } catch {
      return undefined // the tab closed while it was being asked
    } finally {
      if (session) {
        this.asking.delete(session)
        cdp.send('Target.detachFromTarget', { sessionId: session }).catch(() => {})
      }
    }
  }

  private async show(v: View, tabId: string): Promise<void> {
    this.leave(v)
    const cdp = await this.connect()
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: tabId,
      flatten: true,
    })
    if (v.closed) return void this.tell('Target.detachFromTarget', { sessionId })
    // set before the screencast starts: its first picture may arrive ahead of the answer
    v.tabId = tabId
    v.session = sessionId
    v.quality = QUALITY
    v.cast++
    try {
      await cdp.send('Page.enable', {}, sessionId)
      // the window is off screen and never the Mac's active one: without this a page acts unfocused (a drag selects nothing)
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId)
      await this.cast(v, sessionId)
    } catch (e) {
      if (v.session === sessionId) this.leave(v)
      throw e
    }
  }

  private cast(v: View, sessionId: string): Promise<unknown> {
    return (this.cdp as Cdp).send(
      'Page.startScreencast',
      { format: 'jpeg', quality: v.quality, maxWidth: v.maxW, maxHeight: v.maxH, everyNthFrame: 1 },
      sessionId,
    )
  }

  /** The view's tab or session is gone: nothing of it is kept. */
  private lost(v: View): void {
    v.session = v.tabId = null
    v.held = null
    this.forget(v)
    v.pointer.buttons = 0
    v.keys.clear()
  }

  private leave(v: View): void {
    const session = v.session
    if (session && this.cdp) releaseButtons(this.cdp, session, v.pointer)
    this.lost(v)
    if (!session) return
    this.tell('Page.stopScreencast', {}, session)
    this.tell('Target.detachFromTarget', { sessionId: session })
  }

  private sayTabs(v: View): void {
    if (v.closed || !v.session) return
    let list = [...this.tabs]
    // more than a frame lists: the newest, and always the one shown
    if (list.length > BROWSER_TABS_MAX) {
      const shown = list.filter(([id]) => id === v.tabId)
      list = [...shown, ...list.filter(([id]) => id !== v.tabId).slice(1 - BROWSER_TABS_MAX)]
    }
    const frame = (urlBytes: number) => ({
      view_id: v.viewId,
      tabs: list.map(([id, t]) => ({
        tab_id: id,
        url: clip(t.url, urlBytes),
        title: clip(t.title, BROWSER_TITLE_MAX),
        active: id === v.tabId,
      })),
    })
    let body = frame(BROWSER_SHOWN_URL_MAX)
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_FRAME_BYTES - 1024) body = frame(TAB_URL_SHORT)
    const said = JSON.stringify(body)
    if (said === v.tabsSaid) return
    if (!this.d.send({ ...env(this.d.clock), type: 'browser.tabs', ...body })) return
    v.tabsSaid = said
    this.answered(v)
  }

  /** The page has heard from this view: the limit on the first word is over. */
  private answered(v: View): void {
    if (v.answer === null) return
    this.d.clock.clearTimeout(v.answer)
    v.answer = null
  }

  // ---- pictures ----------------------------------------------------------------------------------------------------

  private onPicture(v: View, p: Picture): void {
    this.sweepDevices()
    if (v.closed || !v.session || !v.tabId) return
    v.untold++
    this.d.clock.clearTimeout(v.settle)
    // the picture waiting is out of date now: dropped, and Chrome told at the next pace slot
    if (v.held) v.owed.push(v.held)
    v.held = null
    const bytes = Buffer.byteLength(p.data, 'base64')
    if (bytes > BROWSER_JPEG_MAX_BYTES) {
      this.taken(v, p.sessionId)
      return void this.shrink(v)
    }
    v.held = { picture: p, bytes, cast: v.cast, tabId: v.tabId }
    this.pump(v)
  }

  private taken(v: View, ackId: number): void {
    if (!v.session) return
    v.untold = Math.max(0, v.untold - 1)
    this.tell('Page.screencastFrameAck', { sessionId: ackId }, v.session)
  }

  /** Answers Chrome for the dropped pictures, and for `sent` with them. */
  private answerChrome(v: View, sent?: Held): void {
    const all = sent ? [...v.owed, sent] : v.owed
    v.owed = []
    // two or more unanswered and it may have been stopped (or about to be) with the page still painting
    const stopped = v.untold >= 2
    for (const h of all) if (h.cast === v.cast) this.taken(v, h.picture.sessionId)
    v.toldAt = this.d.clock.now()
    if (!stopped) return
    this.d.clock.clearTimeout(v.settle)
    v.settle = this.d.clock.setTimeout(() => this.restart(v), BROWSER_SETTLE_MS)
  }

  /** Nothing more is owed to the screencast that was, and nothing is waited for from it. */
  private forget(v: View): void {
    this.d.clock.clearTimeout(v.settle)
    v.owed = []
    v.untold = 0
  }

  /** The screencast starts again at a lower quality, so the next pictures fit a frame. */
  private shrink(v: View): void {
    if (v.restarting || !v.session) return
    if (v.quality <= QUALITY_MIN) return void this.d.log.warn('browser picture too big to send', { view_id: v.viewId })
    v.quality = Math.max(QUALITY_MIN, v.quality - QUALITY_STEP)
    this.restart(v)
  }

  /** Stops and starts the screencast, which sends the page as it is now. */
  private restart(v: View): void {
    const session = v.session
    if (v.closed || v.restarting || !session) return
    v.restarting = true
    v.cast++
    this.forget(v)
    this.tell('Page.stopScreencast', {}, session)
    this.cast(v, session)
      .catch(() => this.d.log.warn('browser screencast not restarted', { view_id: v.viewId }))
      .finally(() => {
        v.restarting = false
      })
  }

  /**
   * Sends the picture waiting, if the view has credit for it and its turn has come; answers Chrome for dropped pictures when
   * their turn has come; and waits for whichever of the two is next.
   */
  private pump(v: View): void {
    this.d.clock.clearTimeout(v.pace)
    v.pace = null
    if (v.closed) return
    const now = this.d.clock.now()
    const held = v.held
    const unacked = v.inflight.reduce((sum, f) => sum + f.bytes, 0)
    const credit =
      held !== null &&
      v.inflight.length < BROWSER_WINDOW_FRAMES &&
      (unacked === 0 || unacked + held.bytes <= BROWSER_WINDOW_BYTES)
    if (held && credit && now >= v.sentAt + FRAME_GAP_MS) return void this.sendPicture(v, held)
    if (v.owed.length > 0 && now >= v.toldAt + FRAME_GAP_MS) this.answerChrome(v)
    const due = [...(credit ? [v.sentAt + FRAME_GAP_MS] : []), ...(v.owed.length > 0 ? [v.toldAt + FRAME_GAP_MS] : [])]
    if (due.length === 0) return
    v.pace = this.d.clock.setTimeout(
      () => {
        v.pace = null
        this.pump(v)
      },
      Math.max(1, Math.min(...due) - now),
    )
  }

  // Park outside the viewport and request a frame even if the page has stopped painting.
  private async preparePoint(cdp: Cdp, v: View, session: string) {
    if (v.pointer.buttons) return
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: -1, y: -1, button: 'none' }, session, 1500)
    if (v.closed || v.closing || v.session !== session) return
    if (!v.restarting) {
      v.held = null
      this.restart(v)
    }
    return (await this.waitForPicture(v)) ? { ready: v.seq } : undefined
  }

  private async waitForPicture(v: View): Promise<boolean> {
    const before = v.seq
    await new Promise<void>((resolve) => {
      const timeout = this.d.clock.setTimeout(resolve, 1000)
      v.afterPicture = () => {
        this.d.clock.clearTimeout(timeout)
        resolve()
      }
    })
    v.afterPicture = undefined
    return v.seq > before
  }

  private sendPicture(v: View, held: Held): void {
    v.held = null
    const raw = Buffer.from(held.picture.data, 'base64')
    const size = jpegSize(raw)
    if (!size) return void this.answerChrome(v, held)
    const { deviceWidth, deviceHeight, offsetTop } = held.picture.metadata
    const tab = this.tabs.get(held.tabId)
    const geometry: DrawnGeometry = {
      seq: v.seq + 1,
      tabId: held.tabId,
      ...size,
      deviceWidth,
      deviceHeight,
      offsetTop,
      url: clip(tab?.url ?? '', BROWSER_SHOWN_URL_MAX),
    }
    const frame: Frame = {
      ...env(this.d.clock),
      type: 'browser.frame',
      view_id: v.viewId,
      seq: v.seq + 1,
      tab_id: held.tabId,
      ...size,
      jpeg: raw.toString('base64url'),
      url: geometry.url,
      title: clip(tab?.title ?? '', BROWSER_TITLE_MAX),
    }
    const sent = this.d.send(frame)
    this.answerChrome(v, held)
    if (!sent) return
    this.answered(v)
    v.seq++
    v.sentAt = this.d.clock.now()
    v.inflight.push({ seq: v.seq, bytes: held.bytes, geometry })
    v.afterPicture?.()
    this.watchStall(v, false)
  }

  /** While pictures are unacked, a view that acks nothing for BROWSER_STALL_MS is ended. `progress` starts the time over. */
  private watchStall(v: View, progress: boolean): void {
    if (progress || v.inflight.length === 0) {
      this.d.clock.clearTimeout(v.stall)
      v.stall = null
    }
    if (v.inflight.length > 0)
      v.stall ??= this.d.clock.setTimeout(() => this.closeView(v, 'lag', true), BROWSER_STALL_MS)
  }

  // ---- ending ------------------------------------------------------------------------------------------------------

  /** A revoke made where this process cannot be told (the devices file) is noticed here, at most once a second. */
  private sweepDevices(): void {
    const now = this.d.clock.now()
    if (!this.d.deviceOk || now - this.lastDeviceCheck < DEVICE_CHECK_MS) return
    this.lastDeviceCheck = now
    for (const v of [...this.views.values()]) if (!this.d.deviceOk(v.deviceId)) this.closeView(v, 'refused', true)
  }

  private sendClosed(viewId: string, why: BrowserClosedWhy, reason?: string, installableMb?: number): void {
    const said = reason ? { reason } : {}
    // the offer goes just BEFORE the close, as its own frame: an older page parses a close strictly, and drops a type it does not know
    if (installableMb)
      this.d.send({
        ...env(this.d.clock),
        type: 'browser.install',
        view_id: viewId,
        pct: 0,
        installable_mb: installableMb,
      })
    this.d.send({ ...env(this.d.clock), type: 'browser.closed', view_id: viewId, why, ...said })
  }

  private closeView(v: View, why: BrowserClosedWhy, tell: boolean, reason?: string, installableMb?: number): void {
    if (v.closed) return
    v.closed = true
    v.afterPicture?.()
    this.answered(v)
    this.d.clock.clearTimeout(v.pace)
    this.d.clock.clearTimeout(v.stall)
    this.d.clock.clearTimeout(v.closeWait)
    if (this.views.get(v.viewId) === v) this.views.delete(v.viewId)
    if (tell) this.sendClosed(v.viewId, why, reason, installableMb)
    this.leave(v)
    this.release()
    if (!this.views.size) this.d.idle?.()
  }
}

type TargetInfo = {
  targetId: string
  type: string
  url: string
  title: string
  embedderData?: { tabActive?: boolean }
}
type Picture = {
  data: string
  sessionId: number
  metadata: { deviceWidth: number; deviceHeight: number; offsetTop: number }
}
