// The hook a thread session runs, from the sealed kit release (or the caller's own file) staged where it runs. Moved out of workerPlanner as it was.
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { type HookPlace, installWorkerHook, kitVendor, releaseHook, rootedWorkerHook } from './worker-hook.ts'
import type { PlannerInputs } from './workers-wiring.ts'

/** The thread's hook, or why there is none. `fences`: every folder any session works in (the hook is never put in one). */
export function threadHook(
  i: PlannerInputs,
  p: WorkerPlanRequest,
  fences: readonly string[],
): HookPlace | { problem: string; absent?: true } {
  const src =
    i.permissionHook !== undefined
      ? { source: i.permissionHook }
      : releaseHook(i.kitVendor ?? kitVendor(process.env), fences)
  return 'problem' in src
    ? src
    : 'rooted' in src && src.rooted
      ? rootedWorkerHook(src.source, p.baseEnv, i.resolvePython, fences, 'verified' in src ? src.verified : undefined)
      : installWorkerHook(
          i.talosHome,
          src.source,
          p.baseEnv,
          i.resolvePython,
          fences,
          'verified' in src ? src.verified : undefined,
          p.dry === true,
        )
}
