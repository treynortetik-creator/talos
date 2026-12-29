/**
 * `workers/<thread>/tabs-wanted.json` (the bridge writes, the Mac reads): a card of several questions could be made for this thread now (the relay
 * takes one, and no question of the hook's waits). Only then does the Mac press the arrows that read the other tabs. The bridge writes it again
 * every TABS_WANTED_REFRESH_MS and takes it away when that stops being true; the Mac ignores one older than TABS_WANTED_MAX_AGE_MS. It answers
 * nothing: written by anything else, the most it does is let the Mac read an ask no person is looking at.
 */
export const TABS_WANTED_FILE = 'tabs-wanted.json'

/**
 * Main's own card and result files, apart from a worker's `dialog-card.json` / `dialog-result.json` in the same folder (the
 * default thread holds both Main's dialog and its worker's). The bridge writes the card file; the Mac writes the result file.
 * Until the Mac app writes `main-dialog-result.json` the bridge also takes Main's result from the shared name.
 */
export const MAIN_DIALOG_CARD_FILE = 'main-dialog-card.json'
export const MAIN_DIALOG_RESULT_FILE = 'main-dialog-result.json'

/** The list's file in the Talos home: a session may not read or write it (the guards and the OS sandbox name it). */
export const MCP_ADDED_FILE = 'mcp-added.json'

/** Files in `$TALOS_APP_HOME`. The sign-in is the whole computer's, so they are not in a thread's folder. */
export const SIGNIN_FILES = {
  /** The supervisor writes: the login waiting for a code, or how the last one ended. */
  state: 'signin.json',
  /** The bridge writes, the supervisor takes by rename: the owner's signed Send. */
  answer: 'signin-answer.json',
  /** The bridge writes while the app it talks through can draw the code box. */
  app: 'signin-app.json',
} as const

/**
 * Files under `$TALOS_APP_HOME/workers/<thread>/`: `wake`, `control`, `command` and `stop` (hub writes, supervisor consumes and deletes), `nonce` (the
 * supervisor writes it before each start, 0600, and passes the same value in the worker's env as
 * TALOS_APP_WORKER_NONCE; the hub refuses a `hello` without it), `ready` (hub writes it on a good `hello`; the
 * supervisor's start is done when it appears), `mcp.json` and `WORKER.md` (supervisor / main).
 */
export const WORKER_FILES = {
  wake: 'wake',
  // a control the owner tapped (park, resume, restart, fresh; the same WakeFile shape), apart from `wake` so a message pointer
  // written after it can never replace it (BSUP-5). The reader takes it before `wake`, in the same tick.
  control: 'control',
  command: 'command', // the owner's slash command for an SDK thread (#1821): apart from `control`, so no tap or message replaces it
  stop: 'stop', // the owner's Stop for one, likewise. Only the SDK runner reads these two
  nonce: 'nonce',
  ready: 'ready',
  // the hub's word that a session said hello that the record cannot place (a parked or failed entry with no pane): the supervisor only
  // looks at that thread's pane (worker-repair.ts) and deletes the file. It names nothing and asks for nothing else.
  look: 'look',
  // the hub's word that the session was told of its waiting messages at the end of a turn (hub/turn-end.ts): the Mac drops the typed line
  // it owes until exactly the time named here, and deletes the file
  handed: 'handed',
  // Needs-you prompts (dialog-files.ts): the card's state for the Mac, the signed answer to press and the Mac's result
  dialogCard: 'dialog-card.json',
  dialogAnswer: 'dialog-answer.json',
  // Main's own answer (the development-channels card): apart from a worker's, which can sit on the same default thread
  mainDialogAnswer: 'main-dialog-answer.json',
  dialogResult: 'dialog-result.json',
  // the Mac's own record of the signed taps it has acted on, so a copy of one is refused after a relaunch too
  dialogProofsUsed: 'dialog-proofs-used.json',
  mainDialogProofsUsed: 'main-dialog-proofs-used.json',
  // the bridge's record of the capped wakes it wrote (writeWake), for its up-front check when the reader keeps no state. 0600
  wakeWritten: 'wake-written.json',
  // the reader's own record (wake-decision.ts WakeState): the capped wakes it carried out. 0600
  wakeState: 'wake-state.json',
  // the bridge's words (dialog-files.ts): the Mac may walk an ask's other tabs; a permission hook's card is open (HOOK_CARD_FILE)
  tabsWanted: TABS_WANTED_FILE,
  hookCard: 'hook-card.json',
} as const
