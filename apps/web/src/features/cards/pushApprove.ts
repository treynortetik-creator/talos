// Approve on a high-risk card's notification (roadmap #2 (c)): the iPhone app opens the card and the page signs and sends the
// owner's approval at once, with no second tap. This file decides whether it may. No React here, so every rule is unit-tested.
//
// The rules, in the order they are checked:
//   1. Only a tap iOS delivered: the native shell mints a one-time token for the Approve button of a TALOS_CARD notification
//      (TalosPushCore ApproveHandoff) and the page must spend it with the shell (`claim`) before it signs. A link, a typed URL,
//      page content or a plain tap carries no token the shell made, so it can only open (or arm) the card.
//   2. The card is still what the notification showed: pending, unaltered, unexpired, and the shell's hash of the words on the
//      screen equals the hash this page computes from its own copy of the card (the same `cardNotice` / `shownHash` the relay
//      seals and the Mac checks). Only a card the notification showed whole qualifies.
//   3. One send per tap: one run per token (a second caller shares it), the token is marked used here once decided, and the
//      shell spends it too. A tap that launched the app waits (at most 10 s) for the page to be able to sign before it decides.
//   4. Cards that are answered in the app (a CLI card, permission-mode, update-resend, session-error, peer-address) and every
//      kind a notification may not approve never auto-send: they open as before.
import {
  type AgentConfigT,
  type CardT,
  CLI_FIELD_KEY,
  cardExpiryMs,
  cardNotice,
  NATIVE_APPROVABLE_KINDS,
  noticeSubtitle,
  shownHash,
} from '@talos-app/protocol'
import { isAltered, renderedHash } from './logic.ts'

/** Why a card is not approved from its notification. Each one opens the card as before. */
export type PushApproveRefusal =
  | 'not_pending'
  | 'altered'
  | 'expired'
  | 'not_high'
  | 'app_only'
  | 'kind'
  | 'not_whole'
  | 'no_config'
  | 'shown_mismatch'

/** The payload keys of the bridge's own config cards that are answered in the app only (apps/bridge/src/inbound-cards.ts). */
const APP_ONLY_PAYLOAD_KEYS = ['permission_mode', 'update_resend', 'session_error', 'peer_address', 'run_now'] as const

/** True for a card the bridge refuses from a notification and answers only from the app. */
export function isAppOnlyCard(card: Pick<CardT, 'kind' | 'fields' | 'payload'>): boolean {
  if (card.fields.some((f) => f.key === CLI_FIELD_KEY)) return true
  const p = card.payload as Record<string, unknown> | null | undefined
  return (
    card.kind === 'config' ||
    (typeof p === 'object' &&
      p !== null &&
      APP_ONLY_PAYLOAD_KEYS.some((k) => typeof p[k] === 'object' && p[k] !== null))
  )
}

/**
 * Null when `card` may be approved from the notification that showed `shown` (omit `shown` to check everything else first).
 * `config` is the agent config the relay used for the subtitle; `nowMs` is the relay's clock.
 */
export function pushApproveRefusal(
  card: CardT,
  ctx: { config: AgentConfigT | null; nowMs: number; shown?: string },
): PushApproveRefusal | null {
  if (card.state !== 'pending') return 'not_pending'
  if (isAltered(card)) return 'altered'
  if (cardExpiryMs(card) <= ctx.nowMs) return 'expired'
  // a low-risk card keeps its own flow (the notification's background Approve, or the focused button)
  if (card.risk !== 'high') return 'not_high'
  if (isAppOnlyCard(card)) return 'app_only'
  if (!NATIVE_APPROVABLE_KINDS.includes(card.kind)) return 'kind'
  const notice = cardNotice(card)
  if (!notice.complete) return 'not_whole'
  if (!ctx.config) return 'no_config'
  if (ctx.shown === undefined) return null
  return shownHash(notice.text, noticeSubtitle(card.thread_id, ctx.config)) === ctx.shown ? null : 'shown_mismatch'
}

/** What the shell said about a token: the hash of what its notification displayed, or why there is none. */
export type NativeApproveClaim = { ok: true; shown: string } | { ok: false; why: 'none' | 'unavailable' }

export type PushApproveOutcome =
  /** The owner's `card.resolve` primary went (signed with this page's device key) and the relay took it. */
  | { kind: 'sent' }
  /** Open the card as before: armed, its button focused, nothing sent. */
  | { kind: 'open'; why: PushApproveRefusal | 'spent' | 'gone' | 'no_token' }
  /** It would have been approved, but this page cannot sign right now: armed for a manual tap, with a line saying so. */
  | { kind: 'fallback'; why: 'not_ready' | 'unavailable' }
  /** The send was tried and failed; `error` is what the client threw (the card decides what to say). */
  | { kind: 'failed'; error: unknown }

export type PushApproveDeps = {
  /** Spends the token with the native shell (nativePush.ts `claimNativeApprove`). */
  claim: (nonce: string, cardId: string) => Promise<NativeApproveClaim>
  /** The card as the page holds it NOW (read again after every wait). */
  card: () => CardT | undefined
  config: () => AgentConfigT | null
  nowMs: () => number
  /** The socket is up and this device is confirmed: a signed frame can go. */
  canSign: () => boolean
  /** Calls back whenever what `card`, `config` or `canSign` read may have changed; returns the unsubscribe. */
  subscribe: (cb: () => void) => () => void
  /** Signs and sends `card.resolve` primary for this hash. */
  send: (payloadHash: string) => Promise<void>
  /** Called once the decision is made (send, open or fallback), before anything is sent: the arm is spent then. */
  decided?: () => void
  /** How long to wait for the page to be able to sign (tests shorten it). */
  waitMs?: number
  /** How long the shell gets to answer the claim. */
  claimMs?: number
}

/**
 * How long a tap that launched the app waits for the page to be ready to sign (the config, the socket, this device confirmed)
 * before it falls back to the armed card. Well inside the shell token's two minutes (ApproveHandoff.ttl).
 */
export const PUSH_APPROVE_READY_MS = 10_000
/** How long the shell gets to answer a token claim. A claim that never settles counts as no answer: the manual line. */
export const PUSH_APPROVE_CLAIM_MS = 5_000

// Tokens this page already decided. The shell spends them too; this keeps a re-delivered tap (a replaced web view, a retry)
// from even asking twice. A token is put here only once its decision is made, never while it waits.
const spent = new Set<string>()
// The one run of each token still in progress. A second caller (a StrictMode double mount, a second view of the card, the same
// tap delivered again while the first waits) gets the same run and its outcome, never a run of its own.
const running = new Map<string, Promise<PushApproveOutcome>>()

const readyNow = (deps: PushApproveDeps) => deps.config() !== null && deps.canSign()

/** `p`, or a rejection once `ms` passes first. */
function withLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** True once `deps` is ready to sign, false if `ms` passes first. */
function waitReady(deps: PushApproveDeps, ms: number): Promise<boolean> {
  if (readyNow(deps)) return Promise.resolve(true)
  return new Promise((resolve) => {
    let off: () => void = () => {}
    let done = false
    const finish = (v: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      off()
      resolve(v)
    }
    const timer = setTimeout(() => finish(readyNow(deps)), ms)
    off = deps.subscribe(() => {
      if (readyNow(deps)) finish(true)
    })
  })
}

/**
 * Runs one notification Approve: waits (at most `waitMs`) for the page to be able to sign, judges the card as held then, spends
 * the shell's token, judges the card again against what the notification showed, and sends. One run per token.
 */
export function runPushApprove(
  nonce: string | undefined,
  cardId: string,
  deps: PushApproveDeps,
): Promise<PushApproveOutcome> {
  if (!nonce) return Promise.resolve({ kind: 'open', why: 'no_token' })
  const already = running.get(nonce)
  if (already) return already
  if (spent.has(nonce)) return Promise.resolve({ kind: 'open', why: 'spent' })
  const run = decideAndSend(nonce, cardId, deps).finally(() => {
    spent.add(nonce)
    running.delete(nonce)
  })
  running.set(nonce, run)
  return run
}

async function decideAndSend(nonce: string, cardId: string, deps: PushApproveDeps): Promise<PushApproveOutcome> {
  const decide = <T extends PushApproveOutcome>(o: T): T => {
    spent.add(nonce)
    deps.decided?.()
    return o
  }
  const judge = (shown?: string) => {
    const card = deps.card()
    if (!card) return { card, why: 'gone' as const }
    const why = pushApproveRefusal(card, { config: deps.config(), nowMs: deps.nowMs(), ...(shown ? { shown } : {}) })
    return { card, why }
  }
  // A refusal that waiting cannot change (the wrong kind, an app-only card, a decided card) opens at once. Only "not yet"
  // (no config yet, the socket still connecting, this device not confirmed yet) waits.
  const first = judge()
  if (first.why && first.why !== 'no_config') return decide({ kind: 'open', why: first.why })
  if (!(await waitReady(deps, deps.waitMs ?? PUSH_APPROVE_READY_MS)))
    return decide({ kind: 'fallback', why: 'not_ready' })
  // the card may have changed or gone while the page got ready: judge the copy held now
  const ready = judge()
  if (ready.why) return decide({ kind: 'open', why: ready.why })
  let claim: NativeApproveClaim
  try {
    claim = await withLimit(deps.claim(nonce, cardId), deps.claimMs ?? PUSH_APPROVE_CLAIM_MS)
  } catch {
    claim = { ok: false, why: 'unavailable' }
  }
  if (!claim.ok)
    return decide(claim.why === 'none' ? { kind: 'open', why: 'no_token' } : { kind: 'fallback', why: 'unavailable' })
  // and again after the shell answered, now against what the notification showed, right before the send
  const last = judge(claim.shown)
  if (last.why || !last.card) return decide({ kind: 'open', why: last.why ?? 'gone' })
  if (!readyNow(deps)) return decide({ kind: 'fallback', why: 'not_ready' })
  decide({ kind: 'sent' })
  try {
    await deps.send(renderedHash(last.card))
    return { kind: 'sent' }
  } catch (error) {
    return { kind: 'failed', error }
  }
}

/** The line on a card that would have been approved from its notification but could not be signed here. */
export const pushApproveFallbackLine = (primaryLabel: string): string =>
  `Not approved yet: this phone couldn't sign it from the notification. Tap ${primaryLabel} to approve.`

/** Tests only. */
export function resetPushApproveForTests(): void {
  spent.clear()
  running.clear()
}
