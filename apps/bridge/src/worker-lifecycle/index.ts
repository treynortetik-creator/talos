export {
  compareLaunch,
  folderMoved,
  folderOf,
  kindMoved,
  type LaunchDebounce,
  lastFolder,
  launchCheck,
  launchedRecord,
  NO_CHANGE_PENDING,
  ranIn,
  subThreadFolderProblem,
  unreadFolder,
  wantedLaunch,
} from './worker-launch.ts'
// The thread-session lifecycle: one deep module, three operations. See interface.ts.

// whether the pane shows the Esc-to-interrupt hint (Main's runtime switch waits on it)
export { escHintShown } from './cut-turn.ts'
// what the SDK thread runner (sdk-thread/) shares with it
export {
  type LoggedWorkerEvent,
  logWorkerEvents,
  readWorkerEvents,
  WORKER_EVENTS_AHEAD_MS,
  WORKER_EVENTS_FILE,
  WORKER_EVENTS_READ_CAP,
  WorkerEventsReader,
} from './event-log.ts'
export type {
  Receipt,
  StartRefusal,
  WorkerAsked,
  WorkerEvent,
  WorkerIntent,
  WorkerLifecycle,
  WorkerSnapshot,
} from './interface.ts'
export type { LifecycleClock } from './lifecycle.ts'

// The bridge reads worker events through this entry point. Only the supervisor builds the manager.
export const createWorkerLifecycle: typeof import('./lifecycle.ts').createWorkerLifecycle = (...args) => {
  const lifecycle = require('./lifecycle.ts') as typeof import('./lifecycle.ts')
  return lifecycle.createWorkerLifecycle(...args)
}
// and the shared files the runner keeps beside the pane engine (nonce, wake and control)
export { giveSession, HANDOFF_FILE, type Handoff, peekHandoff, SDK_HOLD_S, takeHandoff, takeSession } from './switch.ts'
export { quietWake, WakeNotices } from './wake-notices.ts'
export { decideControl } from './wake-reader.ts'
export { SLOT_STATES } from './worker-cap.ts'
// the clock check the connect check (supervisor/main-reach.ts) shares with the slots' tick
export { wallJump } from './worker-idle.ts'
// two small helpers the host and the thread list share with the lifecycle's notices, and what the SDK runner needs to say a launch's notices
export {
  cleanTitle,
  closeNoticeRecords,
  type LaunchTold,
  newNoticeRuntime,
  postOutcome,
  WorkerNotices,
} from './worker-notices.ts'
export {
  crashLooping,
  newNonce,
  releaseWorkerFiles,
  SDK_COMMAND_FILES,
  takeWake,
  writeNonce,
} from './workers-file.ts'
