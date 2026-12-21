import { claimSdkStop } from '../router/main-stop-claim.ts'
import { expiryText } from '../sdk-thread/auth-expiry.ts'
import type { SdkMessage } from '../sdk-thread/port.ts'
import type { MainDeps } from './main-deps.ts'

/** A reply that failed to sign in says so on the thread, in the words of the expired login (sdk-thread/auth-expiry.ts). True: the sign-in line was told here, so it is the owner's one line for this turn. */
export function tellAuthExpired(d: Pick<MainDeps, 'authExpired' | 'tell' | 'audit'>, msg: SdkMessage): boolean {
  if (msg.type !== 'assistant' || (msg as { error?: unknown }).error !== 'authentication_failed') return false
  try {
    const line = d.authExpired?.()
    if (!line) return false // none wired, or the window's one line went to another chat: this turn keeps its stop line
    d.tell?.({ kind: 'sdk_line', text: expiryText(line) })
    return true
  } catch {
    d.audit('main_auth_expired_failed')
    return false
  }
}

/** A turn's stop line goes to the thread once: the claim on its result is taken first, so a router that already spoke for it stays quiet. */
export function tellStopLine(
  d: Pick<MainDeps, 'wallMs' | 'tell' | 'audit'>,
  line: string,
  home: string,
  session: string | null,
  uuid: unknown,
) {
  let report = true
  try {
    report = claimSdkStop(home, session, uuid, d.wallMs())
  } catch {
    d.audit('main_sdk_stop_line_failed')
  }
  if (report) d.tell?.({ kind: 'sdk_line', text: line })
}
