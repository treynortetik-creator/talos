import { claimSdkStop } from '../router/main-stop-claim.ts'
import { expiryText } from '../sdk-thread/auth-expiry.ts'
import type { SdkMessage } from '../sdk-thread/port.ts'
import { stopFacts } from '../sdk-thread/stop-reason.ts'
import type { MainDeps } from './main-deps.ts'
import type { MainOwnWaits } from './main-sdk-limits.ts'

/** A reply that failed to sign in says so on the thread, in the words of the expired login (sdk-thread/auth-expiry.ts). True: the sign-in line was told here, so it is the owner's one line for this turn. */
export function tellAuthExpired(
  d: Pick<MainDeps, 'authExpired' | 'signInNeed' | 'tell' | 'audit'>,
  msg: SdkMessage,
): boolean {
  d.signInNeed?.message(msg) // every message: a sign-in that failed, or an answer that proves it works again
  if (msg.type !== 'assistant' || (msg as { error?: unknown }).error !== 'authentication_failed') return false
  try {
    const line = d.authExpired?.()
    if (!line) return false // none wired, or the window's one line went to another chat: this turn keeps its stop line
    d.tell?.({ kind: 'sdk_line', text: expiryText(line), signIn: true })
    return true
  } catch {
    d.audit('main_auth_expired_failed')
    return false
  }
}

/** Whether the host's tick publishes again: a usage limit passed, Main's sign-in flag changed, or a standing hold unsaid for 5 s. */
export function republishDue(
  d: Pick<MainDeps, 'signInNeed' | 'now' | 'wallMs'>,
  waits: Pick<MainOwnWaits, 'passed'>,
  hold: boolean,
  publishedAt: number,
): boolean {
  const passed = waits.passed(d.wallMs())
  const signIn = d.signInNeed?.look() === true
  return passed || signIn || (hold && d.now() - publishedAt >= 5)
}

/** A turn's stop line goes to the thread once: the claim on its result is taken first, so a router that already spoke for it stays quiet. */
export function tellStopLine(
  d: Pick<MainDeps, 'wallMs' | 'tell' | 'audit'>,
  line: string,
  home: string,
  session: string | null,
  /** The reply's own id, when there was one. */
  reply: unknown,
  msg: SdkMessage,
) {
  d.audit('main_stop_said', stopFacts(msg))
  let report = true
  try {
    report = claimSdkStop(home, session, reply ?? msg.uuid, d.wallMs())
  } catch {
    d.audit('main_sdk_stop_line_failed')
  }
  if (report) d.tell?.({ kind: 'sdk_line', text: line })
}
