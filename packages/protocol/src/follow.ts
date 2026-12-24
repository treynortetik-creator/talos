// Follow running agents on the iPhone Lock Screen (#1713). Three halves share this file:
//
//   1. STATE   `follow.state`: the Mac tells the relay, per thread, one of four states (`working`, `waits`, `done`, `stopped`).
//              Ids and states only: never a name, a message, a question, a command, a file or an error text. Latest wins, nothing is
//              stored for the apps. The Mac repeats it every FOLLOW_BEAT_MS while any thread is in play, so a relay that stops hearing
//              it for FOLLOW_STALE_MS says "No news" instead of pretending an agent still works.
//   2. TOKENS  `push.activity`: the phone registers its Live Activity tokens (the push-to-start token and the token of the running
//              box), signed by the device key exactly like `push.apns`.
//   3. WIRE    what the relay hands Apple and what the box on the phone reads (`FollowContentState`). Thread names travel only inside a
//              seal made for the phone's own key (push-rich.ts `sealPush`, kind FOLLOW_SEAL_KIND); Apple sees an opaque row ref and
//              a state code.
//
// Only a relay that lists FOLLOW_FEATURE (ready.features) is sent `follow.state`, so an older relay never meets the frame.
import { z } from 'zod'
import { frame } from './frame-base.ts'
import { DeviceId, IsoTs, ThreadId } from './ids.ts'
import { APNS_ENVS, ApnsToken } from './push.ts'

export const FOLLOW_FEATURE = 'lock-follow/1'

/**
 * The mark of one pairing's box: 16 random bytes the phone makes for this purpose and nothing else (never derived from a name, an address,
 * a key or an id). It rides in the box's fixed attributes, so Apple can read it and it tells nothing; it only lets the app match a token or
 * a tap to the pairing that started the box. It grants nothing by itself. Two phones of one owner have different marks.
 */
export const FollowMark = z.string().regex(/^[A-Za-z0-9_-]{22}$/)

/** The four states the Mac reports. "No news" is never sent: it is what a reader says when the reports stopped. */
export const FOLLOW_STATES = ['working', 'waits', 'done', 'stopped'] as const
export type FollowStateT = (typeof FOLLOW_STATES)[number]
/** What a row shows on the phone: the four above, plus the one the phone and relay work out themselves. */
export type FollowShownState = FollowStateT | 'nonews'

export const FOLLOW_BEAT_MS = 4 * 60_000
/** After this long without a report the box says "No news" (also Apple's stale date). */
export const FOLLOW_STALE_MS = 10 * 60_000
/** Done and Stopped leave the box this long after they happened. */
export const FOLLOW_DONE_MS = 5 * 60_000
/** A working agent starts the box only once it has worked this long (and nobody is at a screen); a waiting one starts it at once. */
export const FOLLOW_WORKING_MIN_MS = 60_000
export const FOLLOW_MAX_ROWS = 3
/** The Mac sends at most this many rows; the relay keeps the top FOLLOW_MAX_ROWS per phone. */
export const FOLLOW_SEND_MAX = 8

export const FollowRow = z.object({
  thread_id: ThreadId,
  /** Any word: one this build does not know is dropped by the reader (`asFollowState`), never the whole frame. */
  state: z.string().max(20),
  /** When the thread entered this state (the Mac's clock). */
  since: IsoTs,
})
export type FollowRowT = z.infer<typeof FollowRow>

export const FollowStateFrame = frame('follow.state', {
  /** Rises with every frame of one bridge run; the relay ignores an older one that arrives late. */
  n: z.number().int().min(0).max(2_000_000_000),
  rows: z.array(FollowRow).max(FOLLOW_SEND_MAX),
})

export function asFollowState(v: unknown): FollowStateT | undefined {
  return FOLLOW_STATES.find((s) => s === v)
}

/** Whoever waits first, then who works, then what stopped, then what is done; newest first inside a state. */
const ORDER: Record<FollowStateT, number> = { waits: 0, working: 1, stopped: 2, done: 3 }
export function rankFollowRows<T extends { state: FollowStateT; since: string }>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (a, b) => ORDER[a.state] - ORDER[b.state] || (a.since < b.since ? 1 : a.since > b.since ? -1 : 0),
  )
}

// ---- tokens ------------------------------------------------------------------------------------------------------------

/** A phone's Live Activity tokens. `unregister` forgets them all (switch off, sign-out). Exact keys; the signature covers every one. */
export const ActivityRegistration = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('push.activity'),
    op: z.enum(['register', 'unregister']),
    device_id: DeviceId,
    env: z.enum(APNS_ENVS).optional(),
    /** Starts a box while the app is closed (iOS 17.2+). */
    start_token: ApnsToken.optional(),
    /** Updates and ends the box that is on the Lock Screen now. */
    activity_token: ApnsToken.optional(),
    /** The pairing's mark (`FollowMark`), made by the phone and handed back with every token. Optional: an older app sends none. */
    mark: FollowMark.optional(),
    /** The box with this token is gone (the owner swiped it away, or a newer box replaced it): the relay forgets that token only if it is the one it holds. */
    ended_token: ApnsToken.optional(),
    ts: IsoTs,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    osig: z.string().length(86),
  })
  .refine(
    (r) =>
      r.op === 'unregister' ||
      (r.env !== undefined &&
        (r.start_token !== undefined || r.activity_token !== undefined || r.ended_token !== undefined)),
    { message: 'register needs an env and a token' },
  )
export type ActivityRegistrationT = z.infer<typeof ActivityRegistration>

// ---- wire --------------------------------------------------------------------------------------------------------------

/** Both halves put this in the seal's AAD (`sealAad` kind), so a seal made for a notification can never open as a row name. */
export const FOLLOW_SEAL_KIND = 'follow'
/** The name of the ActivityAttributes type in the app (Swift `TalosFollowAttributes`). */
export const FOLLOW_ATTRIBUTES_TYPE = 'TalosFollowAttributes'
/** The start push's alert: a fixed phrase, no name, no sound (Apple's page asks for one; whether iOS shows a banner for it needs a real phone). */
export const FOLLOW_START_ALERT = { title: 'Talos', body: 'Following your agents' } as const

/**
 * One row of the box as Apple carries it. `r` is a random reference for this row (never derived from the thread), `s` the state
 * code, `n` the seal holding the thread's name (absent: the row reads "A thread"). A seal is the SealEnvelope of push-rich.ts.
 */
export const FollowWireRow = z.object({
  r: z.string().regex(/^[A-Za-z0-9_-]{8,24}$/),
  s: z.enum(['working', 'waits', 'done', 'stopped', 'nonews']),
  n: z.object({ v: z.literal(1), id: z.string(), epk: z.string(), iv: z.string(), ct: z.string() }).optional(),
})
export type FollowWireRowT = z.infer<typeof FollowWireRow>

export const FollowContentState = z.object({
  v: z.literal(1),
  rows: z.array(FollowWireRow).max(FOLLOW_MAX_ROWS),
  /** How many rows did not fit (the Dynamic Island mark and the footer read it). */
  more: z.number().int().min(0).max(99),
})
export type FollowContentStateT = z.infer<typeof FollowContentState>

// ---- the box's own token, handed over by the app without a page (docs/IOS-PUSH.md "Lock Screen box") ------------------------------------

/** 32 random bytes, base64url: made by the relay for one start push, carried in the box's fixed attributes next to the mark. */
export const FOLLOW_TICKET = /^[A-Za-z0-9_-]{43}$/
/** A ticket is good for the box it started for, at most this long. */
export const FOLLOW_TICKET_MAX_MS = 12 * 3_600_000
/** Token changes one ticket may make; ending the box is not counted and still works after the limit. */
export const FOLLOW_TICKET_MAX_CHANGES = 5

/**
 * `POST /api/push/activity/box`, no cookie and no signature: the ticket is the credential. It names no phone (the relay finds the phone by the
 * ticket's hash) and can set or clear only this box's token. Exactly one of the two tokens.
 */
export const FollowBoxPost = z
  .strictObject({
    v: z.literal(1),
    mark: FollowMark,
    ticket: z.string().regex(FOLLOW_TICKET),
    env: z.enum(APNS_ENVS),
    activity_token: ApnsToken.optional(),
    ended_token: ApnsToken.optional(),
  })
  .refine((r) => (r.activity_token === undefined) !== (r.ended_token === undefined), {
    message: 'exactly one of activity_token and ended_token',
  })
export type FollowBoxPostT = z.infer<typeof FollowBoxPost>

/** The two routes, taken into the table in http.ts. */
export const followRouteDefs = {
  pushActivityRegister: {
    id: 'pushActivityRegister',
    method: 'POST',
    path: '/api/push/activity',
    auth: 'session',
    owner: 'WP1',
    req: ActivityRegistration,
    note: "204; the phone's Lock Screen box tokens, signed by the session's pinned device; 409 not_configured, 401 bad_signature, 409 replay (#1713). An older relay answers 404",
  },
  pushActivityBox: {
    id: 'pushActivityBox',
    method: 'POST',
    path: '/api/push/activity/box',
    auth: 'box-ticket',
    owner: 'WP1',
    req: FollowBoxPost,
    note: "204; the app hands over the Lock Screen box's own token (or says it ended) with the ticket its start push carried; no cookie. 401 for anything else, the same for a wrong, expired and used-up ticket",
  },
} as const
