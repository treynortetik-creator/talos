// Main's SDK host limits and its end-reason type, kept beside main-sdk.ts (moved out to hold that file under the size cap).
import type { MainStopReason } from '@talos-app/protocol'

/** How often the cut-turn marker is written again while a turn streams (well inside the five-minute continuation window). */ export const MARKER_REFRESH_MS = 60_000
/** Main's start may resume a very long conversation: the CLI took ~6 min to load the owner's on 12/06, so the threads' 60 s bound would end every start. */
export const MAIN_INIT_MS = 15 * 60_000

export type EndReason = MainStopReason | 'model_changed'
