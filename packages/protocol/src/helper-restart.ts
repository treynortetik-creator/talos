// Restarting an agent whose bridge is down. The bridge that normally takes the phone's signed `agent.recover` is a child of the
// agent, so it is gone exactly when a restart is wanted. The Mac's background helper (the supervisor) then asks the relay every few
// seconds for the owner's tap (`POST /bridge/restart`, signed with the bridge key), checks the owner's signature itself, and hands it
// to the same restart request file the bridge writes. The relay only holds the tap and passes the answer on: it is never trusted
// about who asked.
import { z } from 'zod'
import { Ulid } from './ids.ts'
import { AGENT_REQUEST_MIN_GAP_MS } from './main-restart.ts'

/** How often the helper asks while the agent is disconnected. */
export const HELPER_POLL_MS = 5_000
/** A helper not heard from for this long is gone: the Mac is asleep, off or away from the network. */
export const HELPER_FRESH_MS = 20_000
/** How long the relay holds a tap nobody has fetched. Short on purpose: a Mac that wakes later must not act on an old one. */
export const HELPER_TAP_HOLD_MS = 12_000
/** How long the relay waits for the outcome of a tap the helper fetched. */
export const HELPER_TAP_SETTLE_MS = 15_000
/** After a restart was started, no other tap is taken for this long: the Mac's own gap between two restarts. */
export const HELPER_RESTART_GAP_MS = AGENT_REQUEST_MIN_GAP_MS

/** The relay's own answer to a tap inside that gap, or while one is held: the app knows it by its text, and shows it as a wait. */
export const HELPER_RESTART_BUSY_TEXT = 'A restart is already under way. Give it 2 minutes, then try again.'

/** What came of a tap, each with the words the phone shows. `restarting` is the only one that restarted anything. */
export const HELPER_RESTART_TEXT = {
  restarting: 'Your Mac is restarting the agent.',
  not_paired:
    'Your Mac does not know this device, so nothing was restarted. Pair it again on your Mac, in Mac Permissions & Startup → Phone & Mac.',
  bad_signature:
    'Your Mac could not confirm that this request came from your device. Nothing was restarted. Try again.',
  clock_off:
    'The clocks on this device and your Mac do not match, so nothing was restarted. Set both to the automatic time, then try again.',
  not_saved:
    'Your Mac could not save the request, so nothing was restarted. Check that its disk is not full, then try again.',
  not_taken: 'Talos on your Mac did not act on the request, so nothing was restarted. Try again in a minute.',
  owner_stopped: 'The agent was stopped on your Mac, so it stays stopped. Start it there from the Talos menu.',
  too_soon: 'The agent was restarted less than 2 minutes ago. Give it a moment, then try again.',
  superseded:
    'The agent was already restarted after this request was sent, so it was not restarted again. If it still does not answer, try again.',
  refused: 'Your Mac did not restart the agent. Open Talos on your Mac to see what it is waiting for.',
} as const
export type HelperRestartOutcomeT = keyof typeof HELPER_RESTART_TEXT
export const HelperRestartOutcome = z.enum(
  Object.keys(HELPER_RESTART_TEXT) as [HelperRestartOutcomeT, ...HelperRestartOutcomeT[]],
)

/** `{}` asks for a tap; `{control_id, outcome}` says what came of the one fetched. */
export const HelperRestartReq = z.union([
  z.strictObject({}),
  z.strictObject({ control_id: Ulid, outcome: HelperRestartOutcome }),
])
export type HelperRestartReqT = z.infer<typeof HelperRestartReq>
/** `tap` is the owner's frame exactly as signed (never a parsed copy: the signature covers fields a parser would drop). */
export const HelperRestartRes = z.object({ tap: z.record(z.string(), z.unknown()).nullable() })
