// What an SDK thread's request changes on its card (hub/server.ts `proveSdkAsker`, sdk-thread/owner-card.ts). Kept out of relay.ts, which is at its size limit.
import { type PermissionRequestT, permissionHiddenReasons } from '@talos-app/protocol'
import type { HookRequest } from './relay-types.ts'

/** The reason for a no when the card could not show what a yes opens: the hub, the relay or the app is too old for it. */
export const OPENS_NOT_SHOWN = 'opens_not_shown'

/** The reason when this computer has no relay and nothing on it can show the owner this question: refused at once, not after the card's hour. */
export const NOBODY_TO_ASK = 'nobody_to_ask'
/** The Mac app looks for a card every two seconds while there is no relay (LocalCardWindow.swift). Not heard for this long: it isn't open. */
export const WINDOW_FRESH_MS = 15_000
/** How long a question waits for that look: a Mac that just woke, or a bridge that just started, has not had one yet. */
export const WINDOW_WAIT_MS = 5000

/**
 * May this request's card offer "for this session"? Not when the SDK asked not to open on approve, and not when the call is too long to
 * show whole (its summary, which carries the cautions, is then left off the card): such a call is allowed once only.
 */
export const sdkSessionOk = (req: HookRequest, request: PermissionRequestT): boolean =>
  !req.sdk || (req.default_no !== true && !permissionHiddenReasons(request).includes('too_long'))
