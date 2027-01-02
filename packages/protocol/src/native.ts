// The JS bridge between the web app and a native shell (a Mac app or an iPhone app that hosts the app in a web view).
// Version 1 of the shell API. Every message is a JSON object with a `type`; every schema is strict, so a field either
// side does not know about is refused rather than ignored. The web side validates what it receives from the shell and
// the shell validates what it receives from the page. Shells cannot do passkeys in a web view; they sign in with the
// one-time setup code (`POST /api/auth/enroll/session`).
//
//   web -> native   mac_settings_get · mac_settings_set · mac_settings_open · ready · notify · badge · open_external · haptic · threads · pair_status · companion_state · companion_reply · terminal_view · terminal_resume · terminal_leave · modal_view · controls_view · pick_folder · dropped_folder · shell_pane · shell_pane_close · run_witness · capture_ack · new_pair_code · phone_question
//   native -> web   mac_settings · mac_settings_result · mac_agent_now · navigate · compose · enroll_code · companion_reply_request · notify_permission · terminal_sessions · terminal_resume_result · terminal_select · run_result · folder_picked · folder_dropped · capture_drop
import { z } from 'zod'
import { normalizeEnrollCode } from './enroll.ts'
import { FolderDropId, MsgId, ThreadId } from './ids.ts'
import {
  MAC_CHARACTER_SIZES,
  MAC_QUIT_SHORTCUTS,
  MAC_SETTING_SWITCH_KEYS,
  MAC_SETTINGS_ROWS,
  MAC_SETTINGS_SECTIONS,
  type MacSettingKey,
} from './mac-settings-rows.ts'

export const NATIVE_SHELL_API = 1
export const NATIVE_FEATURES_MAX = 32

const Feature = z.string().min(1).max(64)
/**
 * An in-app path: starts with a single "/", only URL-safe characters (no backslash, whitespace, control character or
 * quote), resolves to the same origin whatever the base is, and never into the media or API spaces. A shell may resolve it
 * against the relay origin, so every string that a URL parser would send elsewhere is refused (WP-N0 review F3).
 */
const APP_PATH_BASE = 'https://app.invalid'
const AppPath = z
  .string()
  .max(512)
  .regex(/^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/?#-]*$/)
  .refine((p) => {
    try {
      const u = new URL(p, APP_PATH_BASE)
      // Percent-escapes are decoded before the rule is applied, so "/%6dedia" and "/%61pi" are the media and API spaces.
      // Decoding repeats until stable, so a double-encoded spelling ("%256dedia") cannot hide either.
      let decoded = u.pathname
      for (let i = 0; i < 4; i++) {
        const next = decodeURIComponent(decoded)
        if (next === decoded) break
        decoded = next
      }
      return (
        u.origin === APP_PATH_BASE &&
        !decoded.startsWith('//') &&
        !decoded.includes('\\') &&
        // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
        !/[\u0000-\u001f\u007f]/.test(decoded) &&
        !/^\/(media|api|bridge|hook|ws)(\/|$)/i.test(decoded)
      )
    } catch {
      return false
    }
  }, 'not an in-app path')

const ExternalUrl = z
  .string()
  .max(2048)
  .regex(/^(https?:\/\/|mailto:)/i)
  .refine((u) => {
    try {
      return ['http:', 'https:', 'mailto:'].includes(new URL(u).protocol)
    } catch {
      return false
    }
  }, 'http(s) or mailto only')

const msg = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({ type: z.literal(type), ...shape })

// ---- web -> native ----------------------------------------------------------------------------------------------

export const NativeReady = msg('ready', {
  shell_api: z.literal(NATIVE_SHELL_API),
  features: z.array(Feature).max(NATIVE_FEATURES_MAX),
  signed_in: z.boolean(),
})
export const NativeNotify = msg('notify', {
  title: z.string().max(200),
  body: z.string().max(2000),
  navigate: AppPath,
  tag: z.string().min(1).max(100).optional(),
})
export const NativeBadge = msg('badge', { count: z.number().int().min(0).max(99_999) })
export const NativeOpenExternal = msg('open_external', { url: ExternalUrl })
export const NativeHaptic = msg('haptic', {
  kind: z.enum(['light', 'medium', 'heavy', 'selection', 'success', 'warning', 'error']),
})
export const NativeThreads = msg('threads', {
  items: z.array(z.strictObject({ id: ThreadId, name: z.string().min(1).max(80) })).max(100),
})
export const NativePairStatus = msg('pair_status', { state: z.enum(['waiting_pin', 'pinned', 'failed']) })

// ---- the desktop companion's feed (feature `companion/1`, DESKTOP-COMPANION-SPEC 7) -----
/** The most rows the feed carries (Home's order, one row per thread). */
export const COMPANION_ROWS_MAX = 12
/** The longest last reply the page hands the shell, in characters, after it is turned into plain text. */
export const COMPANION_REPLY_MAX = 500
const CompanionCount = z.number().int().min(0).max(99_999)
/** A request id the shell makes up; the answer carries it back so a late answer to an old click is recognised. */
const CompanionReq = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/)
/**
 * Counts and ids only: no thread name, no message text, ever (the shell shows names it already has from `threads`).
 * The row `state` is a closed set on this side. The Mac app drops a row with a state it does not know instead of the
 * whole frame, because the page updates through the relay and the shell does not.
 */
const CompanionHeld = z.strictObject({ thread_id: ThreadId, seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
export const NativeCompanionState = msg('companion_state', {
  link: z.enum(['connecting', 'online', 'offline', 'unreachable']),
  mac_online: z.boolean(),
  busy: z.boolean(),
  needs: CompanionCount,
  working: CompanionCount,
  queued: CompanionCount,
  on_call: CompanionCount,
  unread: CompanionCount,
  failed: CompanionCount,
  rows: z
    .array(
      z.strictObject({
        thread_id: ThreadId,
        state: z.enum(['needs_you', 'ready', 'working', 'queued', 'on_call']),
      }),
    )
    .max(COMPANION_ROWS_MAX),
  last_reply: z
    .strictObject({ thread_id: ThreadId, seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
    .nullable(),
  /** The thread on screen, by the page's own routing (a card page counts as its thread), or null. Optional: an older page omits it. */
  viewing: ThreadId.nullable().optional(),
  /** Replies the page held back because the companion said he delivers them (`companion_replies`), at most one per thread. */
  held: z.array(CompanionHeld).max(COMPANION_ROWS_MAX).optional(),
  /** The epoch of the `companion_replies {on:true}` the page last applied, or null while off: the shell ignores `held` from a frame of an older epoch. */
  replies_epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
})
/** The answer to `companion_reply_request`: plain text, at most COMPANION_REPLY_MAX characters, or null. */
export const NativeCompanionReply = msg('companion_reply', {
  req: CompanionReq,
  thread_id: ThreadId,
  text: z.string().max(COMPANION_REPLY_MAX).nullable(),
  truncated: z.boolean(),
})

// ---- the agent terminal inside the Mac app's main window ----
/** The largest coordinate or size the rectangle carries, in page pixels (far past any screen; a bigger one is a bug). */
export const TERMINAL_RECT_MAX = 20_000
const TerminalCoord = z.number().int().min(0).max(TERMINAL_RECT_MAX)
/**
 * Where the page has left room for the Mac app's own terminal view, in page pixels from the top-left of the page, or null
 * when the terminal screen is not showing. The terminal itself is a native view on this Mac: nothing it shows or types
 * crosses this message, and nothing about it goes to the relay. The shell clamps the rectangle to its window.
 */
/**
 * Which session the terminal view shows: "main" (the agent) or a thread id (that thread's own session). The shell derives the
 * tmux session name from the id itself; the page never names a session. A Mac app that predates the tabs refuses a message
 * with this field, so the page leaves it out for Main.
 */
export const TerminalSessionId = z.union([z.literal('main'), ThreadId])
export const NativeTerminalView = msg('terminal_view', {
  rect: z.strictObject({ x: TerminalCoord, y: TerminalCoord, width: TerminalCoord, height: TerminalCoord }).nullable(),
  session: TerminalSessionId.optional(),
})
/** The owner pressed Resume (or Start) on a parked thread's panel in the Terminal screen. The shell asks the thread's worker to start. */
export const NativeTerminalResume = msg('terminal_resume', { thread_id: ThreadId })

/**
 * The Terminal screen was left. `terminal_view` with a null rect only means "no terminal to lay over this space right now"
 * (a parked tab shows its own panel, a dialog is open): the screen is still open and its tab list must keep following the
 * sessions. This is the message that says the screen is gone.
 */
export const NativeTerminalLeave = msg('terminal_leave', {})

// ---- a modal sheet open in the page ----
/** The feature the Mac app lists in its user agent (`TalosFeatures/…,modal-view`) when it answers `modal_view`. An older app drops the message. */
export const SHELL_FEATURE_MODAL_VIEW = 'modal-view'
/** Listed as `modal-composer` when the Mac app also understands `composer: true` on `modal_view` (issue 1416). An older app is never sent it. */
export const SHELL_FEATURE_MODAL_COMPOSER = 'modal-composer'
/**
 * Where the page's open modal sheet or dialog is, in page pixels from the top-left of the page, or null when none is open. The
 * Mac app keeps its desktop companion off that rectangle so it never covers the sheet's buttons. Geometry only: nothing about what
 * the sheet says or holds crosses this message. `composer: true` says the rectangle is the message composer's box (no sheet is open):
 * he stays off it but may still walk clear of it, where he never walks while a sheet is open.
 */
export const NativeModalView = msg('modal_view', {
  rect: z.strictObject({ x: TerminalCoord, y: TerminalCoord, width: TerminalCoord, height: TerminalCoord }).nullable(),
  composer: z.literal(true).optional(),
})

/** Listed as `controls-view` when the Mac app answers `controls_view` (issue 1581). An older app is never sent it. */
export const SHELL_FEATURE_CONTROLS_VIEW = 'controls-view'
export const CONTROLS_VIEW_MAX = 400
/**
 * Where the buttons, switches, links and fields now on screen are, in page pixels, so the desktop companion stands clear of all of
 * them, and after those the words of the conversation on screen. Geometry only, like `modal_view`: not what any of them is called, says or does.
 * An empty list: none on screen.
 */
export const NativeControlsView = msg('controls_view', {
  rects: z
    .array(z.strictObject({ x: TerminalCoord, y: TerminalCoord, width: TerminalCoord, height: TerminalCoord }))
    .max(CONTROLS_VIEW_MAX),
})

// ---- a new pairing code for this Mac's own window ----
/** The feature the Mac app lists in its user agent (`TalosFeatures/…,new-pair-code`) when it answers `new_pair_code`. An older app drops the message. */
export const SHELL_FEATURE_NEW_PAIR_CODE = 'new-pair-code'
/**
 * The page's pairing screen ran out (expired, said no, not confirmed in time) and the owner pressed Start again: the Mac app makes a
 * fresh one-use code for this window and sends it back as `enroll_code`. It carries nothing: the page never names a code or a device.
 */
export const NativeNewPairCode = msg('new_pair_code', {})

/** The person's answer to the chat's question about the phone (`asks_about_phone` in `mac_agent_now`): the Mac app opens its phone page, or not. */
export const NativePhoneQuestion = msg('phone_question', { connect: z.boolean() })

// ---- the folder picker (Mac app): the Mac's own open panel for a thread's folder ----
/** The feature the Mac app lists in its user agent (`TalosFeatures/pick-folder`) when it can answer `pick_folder`. */
export const SHELL_FEATURE_PICK_FOLDER = 'pick-folder'
/** A request id the page makes up; the answer carries it back. Same shape as the companion's. */
const PickReq = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/)
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const PICK_PATH = /^\/[^\u0000-\u001f\u007f]*$/
const PickPath = z.string().max(512).regex(PICK_PATH)
/**
 * The owner pressed Choose… next to a thread's folder. The shell shows its open panel (folders only, nothing created) at
 * `start` when it is given, and answers `folder_picked`. The page never names what the panel may choose; it only says where to begin.
 */
export const NativePickFolder = msg('pick_folder', { req: PickReq, start: PickPath.optional() })

// ---- a folder dropped on the Talos window (Mac app) ----
/** The feature the Mac app lists in its user agent (`TalosFeatures/…,drop-folder`) when it can answer `dropped_folder`. */
export const SHELL_FEATURE_DROP_FOLDER = 'drop-folder'
/** A folder was just dropped on the page, which sees that but not where the folder is. It asks which one; the Mac app says so once. */
export const NativeDroppedFolder = msg('dropped_folder', { req: PickReq })

// ---- the owner's own shell in the Mac app's Terminal pane (docs/TERMINAL-PANE.md) ----
/** The feature the Mac app lists in its user agent (`TalosFeatures/…,shell-pane`) when it lays a shell over the pane's slot. */
export const SHELL_FEATURE_SHELL_PANE = 'shell-pane'
/** The feature the Mac app lists in its user agent when its own settings have the field for a Slack bot's token (#1812). */
export const SHELL_FEATURE_SLACK_BOT_TOKEN = 'slack-bot-token'
/**
 * Where the page has left room for a thread's Terminal pane, in page pixels from the top-left of the page, or null while the
 * slot is not showing (another pane tab is in front, a dialog covers it, the column is collapsed): the shells keep running.
 * The pane is a native view on this Mac running the owner's login shell. The page says where and for which thread, nothing
 * else: no folder the shell must use, no command, no text. `cwd` is what the page believes the thread's folder is; a shell
 * may check it against its own record but never starts a shell there on the page's word.
 */
export const NativeShellPane = msg('shell_pane', {
  thread_id: ThreadId,
  rect: z.strictObject({ x: TerminalCoord, y: TerminalCoord, width: TerminalCoord, height: TerminalCoord }).nullable(),
  cwd: PickPath.optional(),
})
/** The owner closed the Terminal pane of this thread: its shells end. Opening the pane again starts a new shell. */
export const NativeShellPaneClose = msg('shell_pane_close', { thread_id: ThreadId })
/**
 * The page is sending a Run for the Terminal pane (`run_where: 'pane'`, run.ts RUN_PANE_FEATURE): the Mac app records a witness
 * of THIS message, bound to the script's sha256 (hex of the UTF-8 script as the bridge hands it over), only if a real human
 * click or Return reached its window within RUN_PANE_CLICK_MS; a JS call alone records nothing. A pane Run the bridge hands
 * over runs only with a fresh, unused witness for its id and script hash, so a Run signed on a phone or a browser (never
 * witnessed here) is refused. Carries no script text and nothing the shell reads: the shell still gets only what the app writes.
 */
export const NativeRunWitness = msg('run_witness', {
  thread_id: ThreadId,
  client_msg_id: MsgId,
  script_sha256: z.string().regex(/^[0-9a-f]{64}$/),
})

/**
 * The page's answer to `capture_drop`. ok: the image is in the composer as a pending attachment (it may still be uploading),
 * not sent. Not ok: why, so the shell can tell the owner; the shell then discards the image.
 */
export const NativeCaptureAck = msg('capture_ack', {
  req: PickReq,
  ok: z.boolean(),
  reason: z.enum(['not_signed_in', 'bad_image', 'no_thread']).optional(),
})

// ---- one Settings on the Mac: the "This Mac" group (rows and keys: mac-settings-rows.ts) ----
/**
 * The feature the Mac app lists in its user agent (`TalosFeatures/…,mac-settings`) when it answers these. No app lists it yet,
 * so it covers every section, `agent_now` too: the first app to list it draws them all.
 */
export const SHELL_FEATURE_MAC_SETTINGS = 'mac-settings'
/** The Mac app lists it when turning on Keep my Mac awake also opens Talos at login; without it the page doesn't promise that. */
export const SHELL_FEATURE_AWAKE_LOGIN = 'awake-login'
/** The Mac app lists it when it asks in a box of its own for a switch whose press the page could not show. */
export const SHELL_FEATURE_MAC_ASK = 'mac-ask'
/** The feature the page lists in its `ready` when it draws the group. */
export const WEB_FEATURE_MAC_SETTINGS = 'mac-settings/1'
/** Listed beside it by a page that takes `network` in `mac_agent_now`; an older page would refuse the whole message. */
export const WEB_FEATURE_NETWORK_ASK = 'network-ask/1'
/** The page can show the Mac's server offer and ask for its Join sheet. */
export const WEB_FEATURE_ANOTHER_SERVER = 'another-server/1'
/** The page can ask about the phone after setup, and answers `phone_question`. */
export const WEB_FEATURE_PHONE_QUESTION = 'phone-question/1'
/** The text sizes of the web's own control (apps/web/src/lib/theme.ts `TextSize`). */
export const MAC_SETTINGS_TEXT_SIZES = ['default', 'large', 'larger', 'largest'] as const

const MacSwitchKey = z.enum(MAC_SETTING_SWITCH_KEYS)
// The original choices keep their boolean values for older pages and Macs.
const MacAwake = z.union([z.boolean(), z.literal('working')])
const MacCharacterSize = z.enum(MAC_CHARACTER_SIZES)
const MacQuitShortcut = z.enum(MAC_QUIT_SHORTCUTS)
/** null = the default thread. Whether the thread exists is the Mac app's to check (`unknown_thread`). */
const MacNotifyThread = ThreadId.nullable()

/** The page asks for every page row; the answer is `mac_settings`, the current list, even when its `rev` is not new. */
export const NativeMacSettingsGet = msg('mac_settings_get', {})
/**
 * Change one page row. The value's type and range go with the key. A native row has no key here, so it cannot be set: the
 * message is refused whole. Every message the Mac app can read is answered with `mac_settings_result`, a refusal too.
 *
 * The order of the answer: the app applies the set (or refuses it), sends `mac_settings` if anything a list says changed, and
 * only then the result for that `req`. When a list already showed the new value and the save then fails, the list with the old
 * value goes out before the refusal. So the page never writes a value from a result: `ok` only ends the waiting, and the newest
 * list is what shows.
 *
 * A `press` row (mac-settings-rows.ts) is taken only after a person's own press on that row in that window: a real click or key at
 * the Mac, never page script and not an assistive press. One press is spent by one set: a second set needs a second press, else
 * `needs_click`. It is not the click `run_witness` spends, and it never vouches for a Run. An app that lists `mac-ask` may ask in
 * a box of its own instead: it answers `ok` at once, and the list keeps the old value until the owner confirms.
 */
export const NativeMacSettingsSet = z.discriminatedUnion('key', [
  msg('mac_settings_set', { req: CompanionReq, key: MacSwitchKey, value: z.boolean() }),
  msg('mac_settings_set', { req: CompanionReq, key: z.literal('keep_awake_on_ac'), value: MacAwake }),
  msg('mac_settings_set', { req: CompanionReq, key: z.literal('character_size'), value: MacCharacterSize }),
  msg('mac_settings_set', { req: CompanionReq, key: z.literal('quit_shortcut'), value: MacQuitShortcut }),
  msg('mac_settings_set', { req: CompanionReq, key: z.literal('notify_thread'), value: MacNotifyThread }),
])
/**
 * Where the page has left room for a native part (a tab, or `agent_now` at the top of the Agent tab, under which no page row
 * may scroll), in page pixels, or null while the native part must be hidden (a sheet, a menu or the bell popup is open).
 * `theme` and `text_size` are what the page is drawn with, so the two look alike.
 * `agent_now` is as high as the app asked for (`mac_agent_now`), at most 200 px; in a window too low for that and the rows the page sends no rectangle, which is not an error.
 *
 * `theme.name` is a built-in theme, one of `STOCK_THEME_IDS` (theme.ts), and the Mac app paints with its own copy of that
 * palette. The page never sends a custom theme's name or any colour: for a custom theme it sends the nearest built-in, with
 * the right `mode`. A well-formed name the app does not know (a newer page) is drawn as `talos`, never refused; a malformed
 * one is refused. The schema therefore checks the shape of the name only. `row` (search) asks the app to
 * scroll to one native row of that section and highlight it; it goes only with a rectangle. A well-formed id this app does not
 * know (a newer page) opens the section with no highlight; a page row or a row of another section is refused.
 *
 * `enter`: the person's Tab reached the page's one stop for the part, so the keyboard goes on into it. The app does it only with that Tab
 * seen by itself a moment ago; past the part's last control it gives the keyboard back to the stop.
 *
 * `rect: null` is obeyed at once, always: it needs no key window and no sign-in. A rectangle that arrives while the window is
 * not key is remembered and applied, because the page sends each state once. Only clicks in the part, and
 * `mac_settings_set`, need the key window.
 *
 * What the app must do with it, because a compromised page chooses `rect` and `row` and must not steer the owner's real click
 * onto a permission switch:
 * - show its part only at or above a minimum size, and only with its own heading visible (`agent_now`: its state line);
 * - ignore clicks for a short time after its part appears, moves, or scrolls to a row;
 * - show nothing for a page that is not signed in, and take clicks only in the key window.
 */
const NativeMacSettingsPart = msg('mac_settings_open', {
  sheet: z.undefined().optional(),
  section: z.enum(MAC_SETTINGS_SECTIONS),
  rect: z.strictObject({ x: TerminalCoord, y: TerminalCoord, width: TerminalCoord, height: TerminalCoord }).nullable(),
  theme: z.strictObject({ mode: z.enum(['light', 'dark']), name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/) }),
  text_size: z.enum(MAC_SETTINGS_TEXT_SIZES),
  row: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .optional(),
  enter: z.literal(true).optional(),
}).refine((m) => {
  if (m.enter && m.rect === null) return false
  if (m.row === undefined) return true
  if (m.rect === null) return false
  const known = MAC_SETTINGS_ROWS.find((r) => r.id === m.row)
  return known === undefined || (known.draw === 'native' && known.tab === m.section)
}, 'row is a native row of that section, and row and enter go only with a rect')

/** The server notice opens an empty sheet in the Mac's own window. It supplies no address or invite. */
export const NativeMacSettingsOpen = z.discriminatedUnion('sheet', [
  NativeMacSettingsPart,
  msg('mac_settings_open', { section: z.literal('setup'), row: z.literal('join_server'), sheet: z.literal(true) }),
])

export const WEB_TO_NATIVE = {
  mac_settings_get: NativeMacSettingsGet,
  mac_settings_set: NativeMacSettingsSet,
  mac_settings_open: NativeMacSettingsOpen,
  ready: NativeReady,
  notify: NativeNotify,
  badge: NativeBadge,
  open_external: NativeOpenExternal,
  haptic: NativeHaptic,
  threads: NativeThreads,
  pair_status: NativePairStatus,
  companion_state: NativeCompanionState,
  companion_reply: NativeCompanionReply,
  terminal_view: NativeTerminalView,
  terminal_resume: NativeTerminalResume,
  terminal_leave: NativeTerminalLeave,
  modal_view: NativeModalView,
  controls_view: NativeControlsView,
  pick_folder: NativePickFolder,
  dropped_folder: NativeDroppedFolder,
  shell_pane: NativeShellPane,
  shell_pane_close: NativeShellPaneClose,
  run_witness: NativeRunWitness,
  capture_ack: NativeCaptureAck,
  new_pair_code: NativeNewPairCode,
  phone_question: NativePhoneQuestion,
} as const
export const WebToNative = z.discriminatedUnion('type', [
  NativeMacSettingsGet,
  NativeMacSettingsSet,
  NativeMacSettingsOpen,
  NativeReady,
  NativeNotify,
  NativeBadge,
  NativeOpenExternal,
  NativeHaptic,
  NativeThreads,
  NativePairStatus,
  NativeCompanionState,
  NativeCompanionReply,
  NativeTerminalView,
  NativeTerminalResume,
  NativeTerminalLeave,
  NativeModalView,
  NativeControlsView,
  NativePickFolder,
  NativeDroppedFolder,
  NativeShellPane,
  NativeShellPaneClose,
  NativeRunWitness,
  NativeCaptureAck,
  NativeNewPairCode,
  NativePhoneQuestion,
])
export type WebToNativeT = z.infer<typeof WebToNative>

// ---- native -> web ----------------------------------------------------------------------------------------------

/** Standard base64 whose decoded size is at most `max` bytes. */
const base64Bytes = (max: number, what: string) =>
  z
    .string()
    .max(Math.ceil(max / 3) * 4) // cheap length cap first: nothing below runs on a huge string
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((s) => {
      if (s.length % 4 !== 0) return false
      const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
      return (s.length / 4) * 3 - pad <= max
    }, `${what} is too big or not base64`)

export const NativeNavigate = msg('navigate', { path: AppPath })
/**
 * `client_msg_id`: the id the message has already, so one that was sent before is never there twice. `draft`: words typed and not sent, for
 * the thread's box; nothing is sent.
 */
export const NativeCompose = msg('compose', {
  thread_id: ThreadId,
  text: z.string().min(1).max(32_000),
  client_msg_id: MsgId.optional(),
  draft: z.literal(true).optional(),
})
/** The one-time setup code, as the shell read it from the link or the clipboard. */
export const NativeEnrollCode = msg('enroll_code', {
  code: z
    .string()
    .max(64)
    .refine((c) => normalizeEnrollCode(c) !== null, 'not a setup code'),
})
/** The companion wants the newest agent reply in one thread as plain text: for a click on his reply card, or the first line of his reply bubble. */
export const NativeCompanionReplyRequest = msg('companion_reply_request', { req: CompanionReq, thread_id: ThreadId })
/**
 * The Mac companion delivers new replies in other threads himself (his bubble), so the page holds back its own jump banner while
 * `on` is true (it lists what it holds in `companion_state.held`) and toasts what is still held the moment `on` goes false or the
 * shell is lost. Sent whenever it changes, with `shown` whenever he shows held replies, and again after every `ready`; a page that
 * was reloaded, or has no shell, is off.
 */
export const NativeCompanionReplies = msg('companion_replies', {
  on: z.boolean(),
  /** Held replies he has put in front of the owner (bubble or banner): the page drops them from `held`. */
  shown: z.array(CompanionHeld).max(COMPANION_ROWS_MAX).optional(),
  /** Which "on" this is. The page echoes it in `companion_state.replies_epoch`, so a frame sent before the page heard an off cannot be mistaken for a new one. */
  epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
})

/**
 * What macOS says about this app's notification permission, so Settings can tell the truth instead of "not supported".
 * `not_asked` = macOS has not been asked yet (it asks the first time a banner would show); `denied` = turned off in System
 * Settings. Sent when the page is ready and whenever the app comes to the front. A value the page does not know is refused.
 */
export const NativeNotifyPermission = msg('notify_permission', { state: z.enum(['granted', 'denied', 'not_asked']) })

// ---- the Terminal screen's session tabs ----
export const TERMINAL_SESSIONS_MAX = 101
export const TERMINAL_SESSION_STATES = [
  'live',
  'working',
  'idle',
  'starting',
  'parked',
  'stopping',
  'failed',
  'needs_you',
  'not_started',
  'unknown',
] as const
/** What the area under the tabs shows: the raw terminal, a Resume/Start panel, the error, or a plain note. */
export const TERMINAL_PANELS = ['terminal', 'resume', 'error', 'note'] as const
export const TerminalSessionItem = z.object({
  id: TerminalSessionId,
  name: z.string().min(1).max(80),
  /** A state this page does not know reads as "unknown": that tab degrades, the list stays. */
  state: z.enum(TERMINAL_SESSION_STATES).catch('unknown'),
  /** The digit of the Ctrl+digit shortcut that switches to this tab, or null past the ninth. */
  key: z
    .string()
    .regex(/^[1-9]$/)
    .nullable()
    .catch(null),
  panel: z.enum(TERMINAL_PANELS).catch('note'),
  /** The button on a "resume" panel. */
  action: z.enum(['resume', 'start']).nullable().catch(null),
  /** One plain sentence: why it stopped, what it waits on, the error. */
  detail: z.string().max(600).catch(''),
})
export type TerminalSessionItemT = z.infer<typeof TerminalSessionItem>
/**
 * Every session the Terminal screen can show a tab for, pushed when the list changes. One item that cannot be read (a bad id,
 * a missing name) is dropped and the rest stay; an unknown state or panel degrades that one tab. Fields a newer shell adds are
 * ignored, not refused: the list is for display and nothing it carries leaves the page.
 */
export const NativeTerminalSessions = z.object({
  type: z.literal('terminal_sessions'),
  items: z
    .array(z.unknown())
    .max(TERMINAL_SESSIONS_MAX)
    .transform((raw) =>
      raw.flatMap((r) => {
        const p = TerminalSessionItem.safeParse(r)
        return p.success ? [p.data] : []
      }),
    ),
})
/** What the shell said to the last Resume/Start press (its `requestResume` outcomes). */
export const TERMINAL_RESUME_OUTCOMES = ['asked', 'already_pending', 'park_pending', 'failed'] as const
export const NativeTerminalResumeResult = msg('terminal_resume_result', {
  thread_id: ThreadId,
  outcome: z.enum(TERMINAL_RESUME_OUTCOMES),
})

/** The owner pressed Ctrl+1 to Ctrl+9 with the Mac's terminal holding the keyboard: the shell switched the tab and says which. */
export const NativeTerminalSelect = msg('terminal_select', { session: TerminalSessionId })

/** Why a pane Run did not run, as the Mac app says it: the click was not witnessed, it waited too long, the shell did not start, the pane was busy, the app closed, or the script broke the app's own rules (control, bidi or zero-width characters, empty, no final newline, over 4000 characters). */
export const RUN_RESULT_REASONS = [
  'no_witness',
  'expired',
  'not_started',
  'pane_busy',
  'app_closed',
  'bad_script',
] as const
/**
 * What became of a pane Run (`run_witness`), keyed by its message id: ok when the Mac app wrote it into the owner's shell, else
 * a fixed reason. No text: the page never learns what the shell did, only whether the Run went in.
 */
export const NativeRunResult = msg('run_result', {
  client_msg_id: MsgId,
  ok: z.boolean(),
  reason: z.enum(RUN_RESULT_REASONS).optional(),
})

/**
 * The answer to `pick_folder`: the absolute path the owner chose, or null when they cancelled. The page saves it through the
 * same checked thread patch as a typed path, so the Mac (bridge) still decides whether it may be used.
 */
export const NativeFolderPicked = msg('folder_picked', {
  req: PickReq,
  path: PickPath.nullable(),
  /** Why there is no path when the owner did not simply cancel: the Mac app cannot show the panel now, or the folder's name has a character Talos cannot use. */
  why: z.enum(['not_now', 'bad_name']).optional(),
})

/**
 * The answer to `dropped_folder`: the name of the folder of the last drop on this window, told once and only right after the drop, and the
 * random id the Mac app wrote it down under for its bridge. The page isn't told here where the folder is; the bridge's count names the folders above it
 * (`files.folder_result` `place`). No name when there was none, or more
 * than one, or it isn't on this Mac's own disks (`not_local`).
 */
export const NativeFolderDropped = msg('folder_dropped', {
  req: PickReq,
  name: z.string().min(1).max(255).nullable(),
  drop: FolderDropId.optional(),
  why: z.enum(['not_now', 'bad_name', 'not_local']).optional(),
})

// ---- the screenshot hotkey (Mac app): a capture dropped into a thread's composer, never sent by itself ----
/** The feature the web lists in its `ready` when it can take `capture_drop`; the shell sends one only to a page that lists it. */
export const WEB_FEATURE_CAPTURE_DROP = 'capture-drop'
/** A capture is a PNG of at most 8 MB, its long edge at most 2560 px: the shell scales it down to fit before sending. */
export const NATIVE_CAPTURE_MAX_BYTES = 8 * 1024 * 1024
export const NATIVE_CAPTURE_EDGE_MAX = 2560
const CaptureEdge = z.number().int().min(1).max(NATIVE_CAPTURE_EDGE_MAX)
/**
 * The owner pressed the screenshot hotkey. The image goes into a thread's composer as a pending attachment, ready for a line
 * of text; nothing is sent until the owner sends. `thread_id` is set only when the owner pinned a thread in the shell's
 * settings; null lets the page choose (the thread last on screen, else the default one). No app name, window title or screen:
 * the image is all there is. The page answers `capture_ack` with the same `req`.
 */
export const NativeCaptureDrop = msg('capture_drop', {
  req: PickReq,
  thread_id: ThreadId.nullable(),
  mime: z.literal('image/png'),
  data_b64: base64Bytes(NATIVE_CAPTURE_MAX_BYTES, 'capture'),
  width: CaptureEdge,
  height: CaptureEdge,
  mode: z.enum(['full', 'window', 'region']),
})
// ---- one Settings on the Mac: what the app tells the page ----
/** Why a `mac_settings_set` did not happen. The page words them. */
export const MAC_SETTING_REASONS = [
  /** The row needs the owner's own click or key in that window just before, and there was none. */
  'needs_click',
  'locked_while_running',
  'locked_while_threads_run',
  'locked_while_agent_and_threads_run',
  'always_on',
  'unknown_thread',
  'could_not_save',
  'not_available',
] as const
/**
 * Why a row cannot be changed right now. `keep_working` says what has to be stopped, as the app's own switch does:
 * `locked_while_running` the agent, `locked_while_threads_run` the thread agents, `locked_while_agent_and_threads_run` both.
 * `always_on`: the agent runs without a window, so it outlives the app whatever the switch says.
 */
export const MAC_SETTING_LOCKS = [
  'locked_while_running',
  'locked_while_threads_run',
  'locked_while_agent_and_threads_run',
  'always_on',
  'not_available',
] as const
/**
 * What to say under a row, and the keys each code goes with. The page owns the words.
 * `character_snoozed`: the character is switched on but snoozed away. A `mac_settings_set` of `character_show` to true ends the
 * snooze (also when the value already reads true), which is how "End snooze" survives without a message of its own.
 * `after_reopen`: saved; applies when Talos is next opened, and the agent can't start until then.
 * `character_art_problem`: no character art could be loaded or drawn at all (a few rejected clips do not count). It wins over
 * `character_snoozed`. The code only: the app's own text for it holds a file path and is never sent.
 * `character_replies_held`: reply bubbles are held back because a mic has been in use for so long it looks stuck (`micStuck`).
 * `character_mic_unknown`: Talos can't tell whether you're in a meeting, so replies are NOT held back.
 */
export const MAC_SETTING_NOTES = {
  login_needs_approval: ['open_at_login'],
  on_battery: ['keep_awake_on_ac'],
  awake_refused: ['keep_awake_on_ac'],
  character_snoozed: ['character_show'],
  character_art_problem: ['character_show'],
  character_replies_held: ['character_replies'],
  character_mic_unknown: ['character_replies'],
  after_reopen: ['keep_working'],
} as const satisfies Record<string, readonly MacSettingKey[]>
export type MacSettingNote = keyof typeof MAC_SETTING_NOTES
/** The most rows one `mac_settings` carries: room for a newer app's rows, which an older page drops. */
export const MAC_SETTINGS_ROWS_MAX = 64

/** A lock this page does not know keeps the row locked (`not_available`). */
const MacLocked = z.union([z.enum(MAC_SETTING_LOCKS), z.null(), z.string().transform(() => 'not_available' as const)])
/** As sent. Which code is kept is decided with the key, below. */
const MacNote = z.string().nullable()
/**
 * A row as the page reads it, gently: a newer app's extra field is stripped, and a code this page does not know, or one that
 * does not go with the key, becomes null. The row stays either way.
 */
export const MacSettingsRowValue = z
  .discriminatedUnion('key', [
    z.object({ key: MacSwitchKey, value: z.boolean(), locked: MacLocked, note: MacNote }),
    z.object({ key: z.literal('keep_awake_on_ac'), value: MacAwake, locked: MacLocked, note: MacNote }),
    z.object({ key: z.literal('character_size'), value: MacCharacterSize, locked: MacLocked, note: MacNote }),
    z.object({ key: z.literal('quit_shortcut'), value: MacQuitShortcut, locked: MacLocked, note: MacNote }),
    z.object({ key: z.literal('notify_thread'), value: MacNotifyThread, locked: MacLocked, note: MacNote }),
  ])
  .transform((row) => {
    const known = Object.entries(MAC_SETTING_NOTES).find(
      ([code, keys]) => code === row.note && (keys as readonly string[]).includes(row.key),
    )
    return { ...row, note: (known?.[0] ?? null) as MacSettingNote | null }
  })
export type MacSettingsRowValueT = z.infer<typeof MacSettingsRowValue>
/**
 * Every page row the app has, sent on `mac_settings_get` and after every change, wherever it was made. A key that is not
 * listed is one this app does not have. `rev` only grows while the app runs, and it grows whenever a value, a lock, a note or
 * the set of rows differs from the last list: an equal `rev` means the same content, and the page ignores an older one. A row this page
 * cannot read (a newer app's key, a wrong value) is dropped and the rest stay; of two rows with one key the first stands.
 */
export const NativeMacSettings = msg('mac_settings', {
  rev: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  rows: z
    .array(z.unknown())
    .max(MAC_SETTINGS_ROWS_MAX)
    .transform((raw) => {
      const byKey = new Map<string, MacSettingsRowValueT>()
      for (const r of raw) {
        const p = MacSettingsRowValue.safeParse(r)
        if (p.success && !byKey.has(p.data.key)) byKey.set(p.data.key, p.data)
      }
      return [...byKey.values()]
    }),
})
/**
 * The answer to one `mac_settings_set`: `reason` is there exactly when `ok` is false. A reason this page does not know reads
 * as `not_available`, so a newer app's refusal is still shown.
 */
export const NativeMacSettingsResult = msg('mac_settings_result', {
  req: CompanionReq,
  ok: z.boolean(),
  reason: z.union([z.enum(MAC_SETTING_REASONS), z.string().transform(() => 'not_available' as const)]).optional(),
}).refine((m) => m.ok === (m.reason === undefined), 'a reason goes with a refusal, and only with one')

/** How high "My agent now" may be, in page pixels: the page leaves the most until the app says less (`mac_agent_now`), the rest scrolls inside. */
export const MAC_AGENT_NOW_ROOM = { min: 60, max: 200 } as const
/**
 * What the page may know about "My agent now": whether the person's own Stop keeps the agent of this Mac off, so that no notice of the page
 * calls it disconnected or offers a restart that would be refused; and how high its part wants to be, absent until it was drawn once. Sent after `ready` and whenever it changes. It starts nothing: Start
 * stands in the part the Mac app draws.
 * `network`: the agent of this Mac is off the server because of the company's network: why, and the request for its IT team.
 * `asks_about_phone`: setup said nothing of the phone, and the person hasn't been asked yet.
 */
export const NativeMacAgentNow = msg('mac_agent_now', {
  stopped: z.boolean(),
  height: z.number().int().min(MAC_AGENT_NOW_ROOM.min).max(MAC_AGENT_NOW_ROOM.max).optional(),
  network: z.strictObject({ reason: z.string().min(1).max(200), ask: z.string().min(1).max(500) }).optional(),
  offers_another_server: z.boolean().optional(),
  asks_about_phone: z.boolean().optional(),
})

export const NATIVE_TO_WEB = {
  mac_settings: NativeMacSettings,
  mac_settings_result: NativeMacSettingsResult,
  mac_agent_now: NativeMacAgentNow,
  navigate: NativeNavigate,
  compose: NativeCompose,
  enroll_code: NativeEnrollCode,
  companion_reply_request: NativeCompanionReplyRequest,
  companion_replies: NativeCompanionReplies,
  notify_permission: NativeNotifyPermission,
  terminal_sessions: NativeTerminalSessions,
  terminal_resume_result: NativeTerminalResumeResult,
  terminal_select: NativeTerminalSelect,
  run_result: NativeRunResult,
  folder_picked: NativeFolderPicked,
  folder_dropped: NativeFolderDropped,
  capture_drop: NativeCaptureDrop,
} as const
export const NativeToWeb = z.discriminatedUnion('type', [
  NativeMacSettings,
  NativeMacSettingsResult,
  NativeMacAgentNow,
  NativeNavigate,
  NativeCompose,
  NativeEnrollCode,
  NativeCompanionReplyRequest,
  NativeCompanionReplies,
  NativeNotifyPermission,
  NativeTerminalSessions,
  NativeTerminalResumeResult,
  NativeTerminalSelect,
  NativeRunResult,
  NativeFolderPicked,
  NativeFolderDropped,
  NativeCaptureDrop,
])
export type NativeToWebT = z.infer<typeof NativeToWeb>

/** The JSON Schema of one message, for the fixtures the native apps are built against (scripts/native-fixtures.ts). */
export const nativeJsonSchema = (schema: z.ZodType): unknown => z.toJSONSchema(schema, { unrepresentable: 'any' })
