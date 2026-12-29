// The browser panel (feature `browser-view/1`): the owner watches, and drives, the agent's Chrome from the web or the iPhone app.
// A stream of its own, copied closely from the terminal's (frames-term.ts): none of these frames is durable or consumable, the
// relay never stores one, gives one a `relay.seq`, replays one on a bridge hello or pushes one, and one `view_id` is bound to the
// one app socket (and device) that opened it. Opening, closing and every input are owner-signed; the credit (`browser.ack`) and
// everything the Mac sends are unsigned. Input is AT MOST ONCE like the terminal's: each `browser.input` carries a fresh `id` and
// `n` = 1, 2, 3... per `view_id`, and the Mac takes one only when it is the very next n, from the device that opened the view,
// with an id never seen and a fresh `ts`. Every schema is strict with no `.default()`, so a frame that parses is exactly what was
// sent. x and y are in FRAME pixels (the Mac scales them to the page's CSS pixels).
import { z } from 'zod'
import { ownerFrame, strictFrame } from './frame-base.ts'

/** The bridge's hello lists this when it can show and drive a browser; the relay lists it in `ready` only to a bridge or an app. */
export const BROWSER_VIEW_FEATURE = 'browser-view/1'
/** The bridge's hello lists this when it takes `mods` on a `click` (the schema is strict, so an older bridge refuses a click that has them). */
export const BROWSER_CLICK_MODS_FEATURE = 'browser-click-mods/1'

export const BROWSER_POINT_FEATURE = 'browser-point/3'

/** The largest side, in pixels, of a frame the Mac sends and of the area an open asks for. */
export const BROWSER_SIZE_MAX = 4096
/** A `browser.frame` carries at most this many raw JPEG bytes. Under the spec's 192 KiB because the relay's frame cap is 256 KiB
 *  and base64url makes 192 KiB into exactly 256 KiB before the envelope, url and title; a test proves the largest frame fits. */
export const BROWSER_JPEG_MAX_BYTES = 180 * 1024
/** Credit window per view: at most this many frames or this many raw JPEG bytes not yet acked. */
export const BROWSER_WINDOW_FRAMES = 3
export const BROWSER_WINDOW_BYTES = 512 * 1024
/** Views open at once across the owner's account. */
export const BROWSER_MAX_OPEN = 2
/** The relay accepts at most this many input frames per second from one socket; above that, `rate_limited`. */
export const BROWSER_INPUT_PER_S = 60
/** The relay stops sending to a socket that has this many bytes waiting (`browser.closed{why:'lag'}`). */
export const BROWSER_SOCKET_BUFFER_MAX = 1024 * 1024
/** A signed `browser.open` or `browser.input` older than this (or this far ahead) is refused: the Mac checks, with the phone's clock skew allowed. */
export const BROWSER_OPEN_MAX_AGE_MS = 2 * 60_000
export const BROWSER_INPUT_MAX_AGE_MS = 2 * 60_000

/** Bounds on the strings and lists in the frames. Lengths count UTF-16 code units (what JavaScript's `.length` says). */
export const BROWSER_URL_MAX = 8 * 1024
/** A page's address shown in a frame or a tab: shorter than what the owner may send, so the biggest frame (a 180 KiB picture, and
 *  every character of url and title escaped to six bytes) still fits the relay's 256 KiB frame. */
export const BROWSER_SHOWN_URL_MAX = 2048
export const BROWSER_TITLE_MAX = 512
/** The Mac's plain words for why it has no browser (`browser.closed{reason}`). */
export const BROWSER_REASON_MAX = 300
export const BROWSER_TEXT_MAX = 1024
export const BROWSER_KEY_MAX = 32
export const BROWSER_TABS_MAX = 64
export const BROWSER_WHEEL_MAX = 10_000
export const BROWSER_CLICK_MAX_COUNT = 3

export const BROWSER_MODS = ['alt', 'ctrl', 'meta', 'shift'] as const
export const BROWSER_BUTTONS = ['left', 'middle', 'right'] as const
export const BROWSER_TAB_OPS = ['select', 'new', 'close'] as const
/** Why a view ended, in `browser.closed{why}`. Closed list: the page shows words for each. */
export const BROWSER_CLOSED_WHY = ['lag', 'gone', 'refused', 'ended'] as const

/** `bv_` + a ULID, chosen by the page for each open and never reused. */
export const BrowserViewId = z.string().regex(/^bv_[0-9A-HJKMNP-TV-Z]{26}$/)
/** A page's id as the Mac names it (a CDP target id): letters, digits, `_` and `-`, 1 to 64 characters. */
export const BrowserTabId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

const SIZE = z.number().int().min(1).max(BROWSER_SIZE_MAX)
const COORD = z.number().int().min(0).max(BROWSER_SIZE_MAX)
const COUNTER = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const INPUT_N = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
/** What a page shows: any text up to the bound (a page's own URL may be chrome-error:// or data:). Never followed. */
const SHOWN_URL = z.string().max(BROWSER_SHOWN_URL_MAX)
const TITLE = z.string().max(BROWSER_TITLE_MAX)

/** Characters a base64url string (no padding) of `rawBytes` bytes takes. */
const b64Chars = (rawBytes: number): number => Math.floor(rawBytes / 3) * 4 + (rawBytes % 3 ? (rawBytes % 3) + 1 : 0)

/** An address the owner may send the browser to: http, https or about:blank, no whitespace or control characters, 8 KiB at most. */
export const isBrowserNavUrl = (s: string): boolean => {
  if (s.length < 1 || s.length > BROWSER_URL_MAX) return false
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return false
  if (s === 'about:blank') return true
  try {
    const u = new URL(s)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host !== ''
  } catch {
    return false
  }
}
const NAV_URL = z.string().refine(isBrowserNavUrl, { message: 'an http(s) address or about:blank' })

/** The modifiers held (a key's, and a click's when the bridge lists BROWSER_CLICK_MODS_FEATURE): each at most once. */
const MODS = z
  .array(z.enum(BROWSER_MODS))
  .max(BROWSER_MODS.length)
  .refine((m) => new Set(m).size === m.length, { message: 'a modifier twice' })

/** What the owner did, on one `type` field. Every body is strict: a field not listed is refused. */
export const BrowserEvent = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('click'),
    x: COORD,
    y: COORD,
    button: z.enum(BROWSER_BUTTONS),
    count: z.number().int().min(1).max(BROWSER_CLICK_MAX_COUNT),
    mods: MODS.optional(),
  }),
  z.strictObject({ type: z.literal('down'), x: COORD, y: COORD, button: z.enum(BROWSER_BUTTONS) }),
  z.strictObject({ type: z.literal('up'), x: COORD, y: COORD, button: z.enum(BROWSER_BUTTONS) }),
  z.strictObject({
    type: z.literal('point'),
    x: COORD,
    y: COORD,
    seq: INPUT_N,
    request: INPUT_N,
    take: z.literal(true).optional(),
    prepare: z.literal(true).optional(),
  }),
  z.strictObject({ type: z.literal('move'), x: COORD, y: COORD }),
  z.strictObject({
    type: z.literal('wheel'),
    x: COORD,
    y: COORD,
    dx: z.number().int().min(-BROWSER_WHEEL_MAX).max(BROWSER_WHEEL_MAX),
    dy: z.number().int().min(-BROWSER_WHEEL_MAX).max(BROWSER_WHEEL_MAX),
  }),
  z.strictObject({
    type: z.literal('key'),
    key: z.string().min(1).max(BROWSER_KEY_MAX),
    code: z.string().min(1).max(BROWSER_KEY_MAX),
    mods: MODS,
    down: z.boolean(),
  }),
  z.strictObject({ type: z.literal('text'), s: z.string().min(1).max(BROWSER_TEXT_MAX) }),
  z.strictObject({ type: z.literal('nav'), url: NAV_URL }),
  z.strictObject({ type: z.literal('back') }),
  z.strictObject({ type: z.literal('forward') }),
  z.strictObject({ type: z.literal('reload') }),
  z
    .strictObject({ type: z.literal('tab'), op: z.enum(BROWSER_TAB_OPS), tab_id: BrowserTabId.optional() })
    .superRefine((e, ctx) => {
      if (e.op === 'new' && e.tab_id !== undefined)
        ctx.addIssue({ code: 'custom', path: ['tab_id'], message: 'a new tab has no tab_id' })
      if (e.op !== 'new' && e.tab_id === undefined)
        ctx.addIssue({ code: 'custom', path: ['tab_id'], message: 'selecting or closing a tab needs its tab_id' })
    }),
])
export type BrowserEventT = z.infer<typeof BrowserEvent>

export const BrowserTab = z.strictObject({
  tab_id: BrowserTabId,
  url: SHOWN_URL,
  title: TITLE,
  active: z.boolean(),
})

/** max_w and max_h: the largest picture the page can use; the Mac sends frames no larger. `install: true` means "install the
 *  browser first if it is missing, then open"; the page sends it only after the Mac said `installable_mb`, so an older Mac (whose
 *  schema is strict) never sees it. */
export const BrowserOpenFrame = ownerFrame('browser.open', {
  view_id: BrowserViewId,
  max_w: SIZE,
  max_h: SIZE,
  install: z.literal(true).optional(),
})
/** From the app it is owner-signed and ends the view. The relay tells the Mac a socket went away with `browser.closed`, never this. */
export const BrowserCloseFrame = ownerFrame('browser.close', {
  view_id: BrowserViewId,
  why: z
    .string()
    .regex(/^[a-z][a-z_]{0,23}$/)
    .optional(),
})
export const BrowserInputFrame = ownerFrame('browser.input', { view_id: BrowserViewId, n: INPUT_N, ev: BrowserEvent })
/** `upto` is the `seq` of the newest frame the page has drawn: everything up to it is credited back. */
export const BrowserAckFrame = strictFrame('browser.ack', { view_id: BrowserViewId, upto: COUNTER })
export const BrowserFrameFrame = strictFrame('browser.frame', {
  view_id: BrowserViewId,
  seq: COUNTER,
  tab_id: BrowserTabId,
  w: SIZE,
  h: SIZE,
  jpeg: z
    .string()
    .min(1)
    .max(b64Chars(BROWSER_JPEG_MAX_BYTES))
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine((s) => s.length % 4 !== 1),
  url: SHOWN_URL,
  title: TITLE,
})
// A point answer travels on the same private view as the tab strip. No match leaves the part out.
export const BrowserPart = z.strictObject({
  x: COORD,
  y: COORD,
  w: SIZE,
  h: SIZE,
  role: z.enum(['button', 'link', 'heading', 'image', 'text']),
  words: z.string().max(400),
})
export type BrowserPartT = z.infer<typeof BrowserPart>
export const BrowserTabsFrame = strictFrame('browser.tabs', {
  view_id: BrowserViewId,
  point: z
    .strictObject({
      request: INPUT_N,
      // Bounds in the drawn frame's pixels. The app crops the full viewport JPEG to these bounds.
      part: BrowserPart.optional(),
      jpeg: BrowserFrameFrame.shape.jpeg.optional(),
      moved: z.literal(true).optional(),
      ready: INPUT_N.optional(),
    })
    .optional(),
  tabs: z.array(BrowserTab).max(BROWSER_TABS_MAX),
})
/** The most megabytes the Mac may say a browser install takes. */
export const BROWSER_INSTALLABLE_MB_MAX = 2000
/** How far the Mac's download of the browser has got, in whole percent (a few times a second at most). With `installable_mb`
 *  (and `pct: 0`) it is instead the offer: the browser is missing and can be installed, about this many megabytes; the Mac sends
 *  it just BEFORE the `browser.closed` that says why. It rides here, not on `browser.closed`, because an older page parses a
 *  closed strictly and would drop the whole close; an older page drops this frame as a type it does not know. */
export const BrowserInstallFrame = strictFrame('browser.install', {
  view_id: BrowserViewId,
  pct: z.number().int().min(0).max(100),
  installable_mb: z.number().int().positive().max(BROWSER_INSTALLABLE_MB_MAX).optional(),
})
/** A word a newer Mac adds is read as 'ended' (the view is over either way), never a parse failure that hides the close. */
const closedWhy = z
  .string()
  .regex(/^[a-z][a-z_]{0,23}$/)
  .transform(
    (w): BrowserClosedWhy =>
      (BROWSER_CLOSED_WHY as readonly string[]).includes(w) ? (w as BrowserClosedWhy) : 'ended',
  )
/** `reason`: only the Mac says it, when it has no browser to show; text for the owner, never followed. */
export const BrowserClosedFrame = strictFrame('browser.closed', {
  view_id: BrowserViewId,
  why: closedWhy,
  reason: z.string().min(1).max(BROWSER_REASON_MAX).optional(),
})

export type BrowserClosedWhy = (typeof BROWSER_CLOSED_WHY)[number]
