// The thread-session lifecycle: one deep module, three operations. See interface.ts.

export {
  type LoggedWorkerEvent,
  logWorkerEvents,
  readWorkerEvents,
  WORKER_EVENTS_AHEAD_MS,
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
export { createWorkerLifecycle, type LifecycleClock } from './lifecycle.ts'
// two small helpers the host and the thread list share with the lifecycle's notices
export { cleanTitle, postOutcome } from './worker-notices.ts'
