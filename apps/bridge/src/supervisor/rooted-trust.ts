// What the rooted validator trusts for a start (validateSpec's rootedHook and stateScript), from the supervisor's own values.
import { hookStateFile } from './thread-state-seed.ts'
import type { HookPlace } from './worker-hook.ts'
import { hookSharedState } from './worker-hook.ts'
import {
  permissionHookCommand,
  rootedStateScript,
  type WorkerInputs,
  workerHookFixed,
  workerStatusLineCommand,
} from './worker-spec.ts'

/**
 * What the validator trusts on a Talos distro, built here from root's file and the supervisor's own values, never read back from the
 * spec: the whole permission command, the status line, the state script, and the state hooks the active verified release has (the
 * validator derives the expected hook table from these).
 */
export function rootedTrust(hook: HookPlace | null, inputs: WorkerInputs, agentDir: string) {
  if (!hook) return { rootedHook: null }
  const fixed = workerHookFixed(inputs)
  return {
    stateScript: rootedStateScript(hook.script),
    rootedHook: {
      script: hook.script,
      command: permissionHookCommand(hook.script, hook.python, fixed),
      statusLine: workerStatusLineCommand(inputs),
      // a lead's board comes from the supervisor's own folder (the marker lead init wrote), never from the spec
      state: hook.state
        ? {
            python: hook.python,
            fixed,
            agentDir,
            board:
              hookStateFile(inputs.cwd, agentDir, inputs.threadId, hookSharedState(hook.state), inputs.stateFence) ??
              null,
          }
        : null,
    },
  }
}
