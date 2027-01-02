// What no tab may show while the agent's browser tools work: a file of this computer, a page of the browser itself, or its control
// port (whose pages may drive the whole browser and open any file). The tools' own block list sees no redirect and no pop-up, so
// every tab and frame is looked at before and after each call, and a tab that shows something off limits is closed. Closed, not
// emptied: an emptied tab keeps its history, and another session could go back in it while this one looks.
import { type Cdp, connectCdp } from './cdp.ts'

/** The browser's own pages that hold nothing: the empty new tab, and the viewer a PDF opens in. */
const OWN_PAGES = /^(?:chrome:\/\/(?:newtab|new-tab-page)\/|chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\/)/
/** Google's bar on the new tab: a frame with an address of its own. Nothing else at chrome-untrusted: is let through. */
const NEW_TAB = /^chrome:\/\/(?:newtab|new-tab-page)\//
const NEW_TAB_BAR = /^chrome-untrusted:\/\/new-tab-page\/one-google-bar(?:\?|$)/
const ANSWER_MS = 3000
/** A tab with a message box open answers nothing about itself. */
const FRAMES_MS = 1500

export function offLimits(url: string, port: string): boolean {
  if (url === '' || OWN_PAGES.test(url)) return false
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return true
  }
  if (u.protocol === 'blob:') return offLimits(u.pathname === 'null' ? '' : u.pathname, port)
  // by the port alone: a name or an odd spelling can lead to this computer too
  if (/^(?:https?|wss?):$/.test(u.protocol)) return u.port === port
  return !['about:', 'data:', 'chrome-error:'].includes(u.protocol)
}

type Frame = { frame: { id: string; url: string; securityOrigin?: string }; childFrames?: Frame[] }
const frameOffLimits = (f: Frame, port: string, bar = false): boolean =>
  (!(bar && NEW_TAB_BAR.test(f.frame.url)) && offLimits(f.frame.url, port)) ||
  // an empty page opened by another keeps that one's rights
  (/^https?:/.test(f.frame.securityOrigin ?? '') && offLimits(f.frame.securityOrigin as string, port)) ||
  (f.childFrames ?? []).some((c) => frameOffLimits(c, port))

type Target = { targetId: string; type: string; url: string; parentFrameId?: string }
type Look = { target: Target; verdict: 'fine' | 'forbidden' | 'silent'; frames?: Frame }

/** The bar, right inside a new tab: a page's own frame has the page's id. */
export const isNewTabBar = (t: Target, all: Target[]): boolean =>
  t.type === 'iframe' &&
  NEW_TAB_BAR.test(t.url) &&
  all.some((p) => p.type === 'page' && p.targetId === t.parentFrameId && NEW_TAB.test(p.url))

const frameIds = (f: Frame): string[] => [f.frame.id, ...(f.childFrames ?? []).flatMap(frameIds)]

/** The tab's frames, or null when it does not answer in time. */
const framesOf = (cdp: Cdp, sessionId: string, ms: number): Promise<Frame | null> =>
  cdp.send<{ frameTree: Frame }>('Page.getFrameTree', {}, sessionId, ms).then(
    (r) => r.frameTree,
    () => null,
  )

/** `silent`: it did not say which frames it holds (a message box, a crash, a script that never ends). */
async function lookAt(cdp: Cdp, target: Target, port: string, bar: boolean): Promise<Look> {
  if (!bar && offLimits(target.url, port)) return { target, verdict: 'forbidden' }
  try {
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    })
    const frames = await framesOf(cdp, sessionId, FRAMES_MS)
    if (frames) return { target, verdict: frameOffLimits(frames, port, bar) ? 'forbidden' : 'fine', frames }
  } catch {}
  return { target, verdict: 'silent' }
}

/**
 * Closes the tabs that hold these. A frame of another site is a target of its own, which cannot be closed by itself; when its
 * tab cannot be told, every tab goes.
 */
async function closeTabs(cdp: Cdp, looks: Look[], shut: Look[]): Promise<void> {
  const byId = new Map(looks.map((l) => [l.target.targetId, l.target]))
  const holder = new Map(
    looks.flatMap((l) => (l.frames ? frameIds(l.frames) : []).map((id) => [id, l.target.targetId])),
  )
  const pages = looks.filter((l) => l.target.type === 'page').map((l) => l.target.targetId)
  const ids = new Set(
    shut.flatMap((l) => {
      let t: Target | undefined = l.target
      while (t && t.type !== 'page') t = byId.get(holder.get(t.parentFrameId ?? '') ?? t.parentFrameId ?? '')
      return t ? [t.targetId] : pages
    }),
  )
  // the browser ends with its last tab
  if (pages.every((id) => ids.has(id))) await cdp.send('Target.createTarget', { url: 'about:blank' })
  await Promise.all([...ids].map((targetId) => cdp.send('Target.closeTarget', { targetId }).catch(() => {})))
}

/**
 * `down`: the browser did not answer, so nothing is known. `cleared`: a tab was off limits and has been closed. `busy`: every
 * address is fine, but a tab did not say which frames it holds (a message box is open). With `free`, such a tab is closed too.
 */
export async function sweep(endpoint: string, free = false): Promise<'clean' | 'cleared' | 'busy' | 'down'> {
  const port = new URL(endpoint).port
  try {
    const res = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(ANSWER_MS) })
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl: string }
    const cdp = await connectCdp(webSocketDebuggerUrl, { timeoutMs: ANSWER_MS })
    try {
      const { targetInfos } = await cdp.send<{ targetInfos: Target[] }>('Target.getTargets')
      const tabs = targetInfos.filter((t) => t.type === 'page' || t.type === 'iframe')
      const looks = await Promise.all(tabs.map((t) => lookAt(cdp, t, port, isNewTabBar(t, tabs))))
      const forbidden = looks.filter((l) => l.verdict === 'forbidden')
      const silent = looks.filter((l) => l.verdict === 'silent')
      const shut = free ? [...forbidden, ...silent] : forbidden
      if (shut.length) await closeTabs(cdp, looks, shut)
      return forbidden.length ? 'cleared' : silent.length && !free ? 'busy' : 'clean'
    } finally {
      cdp.close()
    }
  } catch {
    return 'down'
  }
}
