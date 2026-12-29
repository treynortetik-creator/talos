export const MAIN_WAKE_FILE = 'run/main-sdk-wake'
/**
 * The two files the Mac app and this supervisor read of each other for Main (both under `<home>/run/`, JSON with a wall-clock `at` in ms):
 *  - `main-sdk-live` (ours): `{pid, at}`, the supervisor's pid while claiming a Mac launch, then the SDK query child's pid. Refreshed every
 *    MAIN_LIVE_REFRESH_MS while it lives; removed only after the child is gone. The app reads "SDK Main is running" from it. The
 *    supervisor's pid also stands there while a stopped Main and its bridge stay here for want of an app (supervisor/main-stopped-claim.ts).
 *  - `main-app-pane` (the app's): `{active: "cli"|"sdk", pane_pid, at, fallback?}`, written again at least every 30 s while the app runs.
 *    `fallback: 1` says this app takes Main back to its pane when the SDK gives up, and tells the owner itself (#1814).
 */
export const MAIN_LIVE_FILE = 'run/main-sdk-live'
export const MAIN_APP_PANE_FILE = 'run/main-app-pane'
/**
 * Beside it (ours too): SDK Main's background tasks and subagents as the agents panel's snapshot, `{session, epoch, at, snapshot}`. The host
 * writes it when the rows change (at most every MAIN_AGENTS_WRITE_MS) and again every MAIN_AGENTS_REFRESH_MS while its child lives; the
 * bridge reads it, and a file older than MAIN_AGENTS_LIVE_MS (or gone) means the host stopped: the rows are then `unknown`.
 */
export const MAIN_AGENTS_FILE = 'run/talos-main-agents.json'
/** The background helper's own record of the code it started from (supervisor/helper-record.ts); the Mac app reads it (#1806). */
export const HELPER_RECORD_FILE = 'run/talos-helper-record.json'
/** The Mac app's own mark that SDK Main gave up and Main went back to its pane while the config still says sdk (#1814). The distinctive stem keeps
 * the guards' bare-name rule from ever touching an ordinary file; only the app writes it. */
export const MAIN_SDK_FELLBACK_FILE = 'run/talos-main-sdk-fellback'
/** Beside it, the app writes the epoch milliseconds of the hold's FIRST write (every refresh writes it again, unchanged). The cap below is
 * measured from it, not from the latest rewrite of the word. Absent, unreadable or left over: the file's own time, as before (#371 item 3). */
export const MAIN_SWITCH_FIRST_FILE = 'run/main-sdk-switch-first'
/** The first time of the hold the owner was last told about (the 15-minute notice), so a restart does not tell again. */
export const MAIN_SWITCH_TOLD_FILE = 'run/main-sdk-switch-told'
/** All seven, for the guards' write-deny lists (guards/rules.ts), in the order they follow `run/main-sdk-switch` there and in the OS sandbox: the switch hold's first-time and told files, the pane, live and helper-record files, the host's agents hand-off and the SDK fallback mark
 * (writing 0 to the first-time file would release the hold at once). */
export const MAIN_APP_SIGNAL_FILES = [
  MAIN_SWITCH_FIRST_FILE,
  MAIN_SWITCH_TOLD_FILE,
  MAIN_APP_PANE_FILE,
  MAIN_LIVE_FILE,
  HELPER_RECORD_FILE,
  MAIN_AGENTS_FILE,
  MAIN_SDK_FELLBACK_FILE,
] as const
