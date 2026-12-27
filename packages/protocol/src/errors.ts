import { z } from 'zod'

export const ErrorCode = z.enum([
  'bad_frame',
  'unauthorized',
  // the passkey step-up was removed (2026-11-14): no relay or bridge sends these two any more; kept so an older app reads them
  'stepup_required',
  'stepup_invalid',
  // a high-risk card answered from a notification: it is approved in the app, never from the lock screen
  'open_in_app',
  'card_not_pending',
  'card_expired',
  'card_hash_mismatch',
  'card_edit_forbidden',
  'config_conflict',
  'config_field_forbidden',
  'integration_disabled',
  'device_not_pinned',
  'sig_invalid',
  'mac_offline',
  'rate_limited',
  'too_large',
  'internal',
  // a downloaded attachment this Mac removed under the owner's retention setting (media_keep_days)
  'media_removed',
  // the Mac has the file, but the relay's volume has no room for it (RELAY_STORAGE_LOW, #2327)
  'relay_storage_low',
  // Schedules (docs/SCHEDULES.md S2.2)
  'scheduler_unavailable',
  'schedule_invalid',
  'schedule_conflict',
  'schedule_not_found',
  'schedule_read_only',
  'already_running',
  'headless_blocked',
  'held',
  'not_owner',
  'stale',
  // Claude Code integration (docs/CLAUDE-CODE.md C2.5, C3.3, C4.2, C4.4)
  'control_stale',
  'command_changed',
  'command_not_allowed',
  'args_invalid',
  'capability_missing',
  'turn_mismatch',
  'stopped_at_mac',
  'model_not_allowed',
  'model_switch_denied',
  'model_switch_pending',
  'effort_change_pending',
  'permission_closed',
  'permission_hidden',
  // Subagent panel (docs/SUBAGENTS.md): an agent_stop for a row that is gone, ended or not stoppable
  'agent_not_found',
  // v2 features
  'search_unavailable', // no FTS5, or the index is empty and building, or the 1.5 s budget ran out
  'bad_query',
  'memory_off',
  'memory_not_found', // also for excluded, private and denylisted paths, with no distinction
  'share_token_invalid',
  'share_disabled',
  // Option C (docs/OPTION-C.md 9.1)
  'worker_unavailable', // the thread's own session can't take this right now
  'worker_cap', // every slot is busy
  'usage_governor', // plan limits are near: no new thread-session starts
  'worker_folder_claimed', // another session works in that folder
  'needs_mac', // a dialog at the Mac needs the owner
  'thread_session_refused', // a config.patch the Mac refused for an Option C reason (front-door thread, bad folder)
])
export type ErrorCodeT = z.infer<typeof ErrorCode>
/**
 * An error code as frames carry it (protocol audit O5): a short string, read as 'internal' when this build does not know
 * it, so an  or a result from a newer relay or Mac still arrives, with its words in  or .
 * Dropping it would leave a refused card.resolve never rolled back and the app's pending request waiting forever.
 */
export const WireErrorCode = z.string().max(64).pipe(ErrorCode.catch('internal'))

/** Codes whose `message` the Mac writes as a sentence for the owner; an unknown code reads as `internal` (WireErrorCode). */
const OWN_WORDS: readonly string[] = ['stale', 'device_not_pinned', 'permission_hidden', 'internal']
const REFUSAL_WHY: Record<string, string> = {
  sig_invalid:
    "It couldn't be confirmed as coming from your device. If this keeps happening, open Talos on your computer.",
  card_not_pending: 'That card was already answered or closed.',
  permission_closed: 'That card was already answered or closed.',
  open_in_app: 'That card has to be answered in the app. Open it there.',
  card_expired: 'That card had expired.',
  card_hash_mismatch: 'That card had changed. Open it and check before you answer.',
  config_conflict: 'Your settings had changed in the meantime. Check them before you make the change again.',
}
/** Why the Mac refused something, in words for the owner; `other` for a code with none. The code itself is never shown. */
export function refusalWhy(code: string, message: string, other = ''): string {
  return OWN_WORDS.includes(code) ? message : (REFUSAL_WHY[code] ?? other)
}

/** Close reason beside 4401: the owner let a new Mac take over, so this Mac's key is over for good (`closeMoved`, new-mac.ts, adds where to). */
export const CLOSE_MOVED = 'moved'

/** WebSocket close codes (3.4). */
export const WS_CLOSE = {
  /** Standard 1012 "Service Restart": the relay is stopping for a deploy; come back at once. */
  RESTARTING: 1012,
  BAD_FRAME: 4400,
  UNAUTHORIZED: 4401,
  BAD_ORIGIN: 4403,
  HANDSHAKE_TIMEOUT: 4408,
  SUPERSEDED: 4409,
  FRAME_TOO_LARGE: 4413,
  RATE_LIMITED: 4429,
} as const

/** Max frame size before and after authentication (3.4). */
export const MAX_FRAME_BYTES_UNAUTH = 64 * 1024
export const MAX_FRAME_BYTES = 256 * 1024
