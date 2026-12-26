// What an SDK thread's request changes on its card (hub/server.ts `proveSdkAsker`, sdk-thread/owner-card.ts). Kept out of relay.ts, which is at its size limit.
import { type PermissionRequestT, permissionHiddenReasons } from '@talos-app/protocol'
import type { HookRequest } from './relay-types.ts'

/** The reason for a no when the card could not show what a yes opens: the hub, the relay or the app is too old for it. */
export const OPENS_NOT_SHOWN = 'opens_not_shown'

/**
 * May this request's card offer "for this session"? Not when the SDK asked not to open on approve, and not when the call is too long to
 * show whole (its summary, which carries the cautions, is then left off the card): such a call is allowed once only.
 */
export const sdkSessionOk = (req: HookRequest, request: PermissionRequestT): boolean =>
  !req.sdk || (req.default_no !== true && !permissionHiddenReasons(request).includes('too_long'))
