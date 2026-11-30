// What test/worker-lifecycle/ may look inside a lifecycle for (testing.ts). Production code never reads it.
import type { WorkerLifecycle } from './interface.ts'
import type { WorkerManager } from './workers.ts'

export type Inside = { engine: WorkerManager; idle(): Promise<void> }
const inside = new WeakMap<WorkerLifecycle, Inside>()
export const register = (l: WorkerLifecycle, i: Inside): void => {
  inside.set(l, i)
}
export const insideOf = (l: WorkerLifecycle): Inside => {
  const i = inside.get(l)
  if (!i) throw new Error('not a lifecycle made by createWorkerLifecycle')
  return i
}
