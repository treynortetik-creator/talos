// "Update Mac" on the phone (#1672). The owner's signed `agent.recover` names one exact version; the bridge puts it, with its proof, in
// the updater's own folder, and the Mac app checks the signature itself before it does what its own "Update now" does. The Mac says
// back in a second small file what it runs and where an update stands; the bridge copies that into its health beat.
import { z } from 'zod'
import { Ulid } from './ids.ts'

/** Both files are in this folder of the Talos home. Sessions cannot write there (guards/rules.ts). */
export const MAC_UPDATE_DIR = 'auto-update'
export const MAC_UPDATE_REQUEST_FILE = 'phone-request.json'
export const MAC_UPDATE_STATUS_FILE = 'phone-status.json'
export const MAC_UPDATE_STATUS_MAX_BYTES = 2048

/** `agent.recover` actions only the Mac app answers. Apart from AgentRecoverAction: no supervisor and no helper ever takes them. */
export const MacUpdateAction = z.enum(['update_mac', 'cancel_mac_update'])
export type MacUpdateActionT = z.infer<typeof MacUpdateAction>

export const MacVersion = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/)

/**
 * Where an update stands on the Mac. `ready`: `version` can be installed from here. `waiting`: asked for, it goes in when the agent has
 * finished. `held`: ready, but the agent could not restart now, so the Mac tries again by itself. `went_back`: `version` did not start
 * properly and the version before it runs again.
 */
export const MacUpdateState = z.enum(['none', 'ready', 'waiting', 'held', 'updating', 'failed', 'went_back'])

/** What the health beat carries about the Mac update. */
export const MacUpdateBeat = z.object({
  installed: MacVersion,
  state: MacUpdateState,
  version: MacVersion.optional(),
  /** The agent is answering on the new version while the Mac finishes checking it. */
  agent_ready: z.literal(true).optional().catch(undefined),
  /** The Mac app is not open, so it does not update. `state` is then `none`. Left out while it is open, and by an older bridge. */
  closed: z.literal(true).optional().catch(undefined),
  /** For a week now a newer public release has been out and this Mac still runs `installed`, with automatic updates on. */
  behind: z.literal(true).optional().catch(undefined),
})
export type MacUpdateBeatT = z.infer<typeof MacUpdateBeat>

/** What the Mac did with a request, in the words the phone shows. `taken` is the only one that did anything. */
export const MAC_UPDATE_TEXT = {
  taken: 'Sent to your Mac.',
  not_ready: 'That update is no longer waiting on your Mac. Nothing was changed.',
  failed_before: 'That version didn’t start properly on your Mac before, so it can only be installed there.',
  already_started: 'The update has already started.',
  not_yours: 'Your Mac could not confirm that this came from your device. Nothing was changed. Try again.',
  clock:
    'The clocks on this device and your Mac do not match, so nothing was changed. Set both to the automatic time, then try again.',
  just_started: 'Talos on your Mac had only just started. Nothing was changed. Try again.',
  no_answer: 'Talos on your Mac did not answer, so nothing was changed. Try again in a minute.',
} as const
export type MacUpdateOutcomeT = keyof typeof MAC_UPDATE_TEXT

/** phone-status.json, written by the Mac app about twice a minute and at every change. */
export const MacUpdateStatusFile = MacUpdateBeat.extend({
  v: z.literal(1),
  at: z.number().int().nonnegative(), // unix ms
  /** The newest request the Mac decided on. */
  asked: z
    .object({ control_id: Ulid, outcome: z.string().max(40) })
    .optional()
    .catch(undefined),
})
