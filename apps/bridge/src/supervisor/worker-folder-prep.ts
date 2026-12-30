// What a thread session's start does to its own folders before the launch: the worker's folder in the Talos home, its live state file in
// the agent folder, and the answer to Claude Code's trust question for a folder the owner chose (workers-wiring.ts).

import { claudeConfigFile } from '../claude-dir.ts'
import { ensureDir } from '../fsutil.ts'
import { workerDir } from '../worker/files.ts'
import type { SettingsFolder } from '../worker/project-settings.ts'
import { preAcceptFolderTrust } from './folder-trust.ts'
import { ownerChose } from './owner-folders.ts'
import { carriedFenceFolder } from './state-fence.ts'
import { SHARED_STATE_DIR, seedThreadState, stateHome } from './thread-state-seed.ts'
import { hookSharedState } from './worker-hook.ts'
import type { PlannerInputs } from './workers-wiring.ts'

/**
 * The worker's own folder in the Talos home, and its live state file in the agent folder (made if missing; a problem is audited
 * and never stops the start).
 */
export function prepareWorkerFolder(
  i: PlannerInputs,
  thread: {
    id: string
    agent?: string | undefined
    memory?: boolean
    name?: string | null
    cwd: string
    sub?: { parentId?: string }
  },
  audit: PlannerInputs['audit'],
  trustFolder: string | null,
  sharedOk = true,
  fence?: string | null,
): void {
  ensureDir(workerDir(i.talosHome, thread.id))
  if (trustFolder !== null) acceptFolderTrust(i, thread, trustFolder, audit)
  if (thread.memory === false) return
  // a lead's state is its own BOARD.md: no file is seeded in the agent folder, where its fence denies the edit; another thread in
  // a lead's folder keeps its file in that folder (.talos-threads), outside the fence
  const home = stateHome(trustFolder, i.agentDir, thread.id, sharedOk, fence, thread.agent !== undefined)
  const seeded =
    home.kind === 'lead' || home.kind === 'board'
      ? { ok: 'created' as const }
      : home.kind === 'shared'
        ? seedThreadState(
            home.root,
            thread.id,
            thread.name,
            SHARED_STATE_DIR,
            '',
            thread.agent === undefined ? undefined : i.agentDir,
          )
        : seedThreadState(i.agentDir, thread.id, thread.name)
  if ('problem' in seeded) audit?.('worker_state_seed_failed', { thread: thread.id, why: seeded.problem })
}

/**
 * The owner chose this folder for the thread: Claude Code's trust question for it is answered now (folder-trust.ts), before the
 * session starts. Never the agent folder (Main's own start sees to that one, main-kit.ts). A refusal or a failure never stops the start: it is
 * audited, and the question on the pane then reaches the phone as a card (worker-dialogs.ts).
 */
function acceptFolderTrust(
  i: PlannerInputs,
  thread: { id: string; cwd: string; sub?: { parentId?: string } },
  folder: string,
  audit: PlannerInputs['audit'],
): void {
  // only a folder the owner chose (a signed config.patch: owner-folders.ts), never one `lead init` or a hand edit wrote: for those
  // the trust card shows the folder and the owner decides
  const ids = [thread.id, ...(thread.sub?.parentId ? [thread.sub.parentId] : [])]
  if (!ownerChose(i.talosHome, ids, thread.cwd, folder)) {
    audit?.('worker_folder_trust_refused', {
      thread: thread.id,
      why: 'the folder is not recorded as the owner’s choice',
    })
    return
  }
  const r = preAcceptFolderTrust({
    configFile: claudeConfigFile(i.configHome ?? i.userHome, i.claudeDir),
    folder,
    chosen: [thread.cwd],
    home: i.userHome,
    talosHome: i.talosHome,
    agentDir: i.agentDir,
  })
  if (!r.ok) audit?.('worker_folder_trust_refused', { thread: thread.id, why: r.why })
  else if (r.wrote) audit?.('worker_folder_trust_accepted', { thread: thread.id })
}

/**
 * What the thread's state home depends on, read once at each start: the folder whose carried fence denies the agent folder (the
 * thread's own or its repo roots', or its parent's when `parent` is given: state-fence.ts), and whether a `.talos-threads` state file
 * may be named to this session. The sealed thread-state hook it runs must know that path (hookSharedState). An older kit's does not,
 * and a thread in its lead's own folder then shares its lead's BOARD.md as it did before (stateHome's `sharedOk`), with one audit line.
 */
export function stateWhere(
  i: PlannerInputs,
  threadId: string,
  hookState: unknown,
  folder: string | null,
  loaded: readonly SettingsFolder[],
  parent: string | null | false,
  audit: PlannerInputs['audit'],
): { sharedOk: boolean; stateFence: string | null } | { refused: string } {
  const sharedOk = hookSharedState(hookState)
  const stateFence =
    folder === null ? null : carriedFenceFolder(loaded, parent || null, i.agentDir, threadId, i.userHome, sharedOk)
  if (typeof stateFence === 'object' && stateFence !== null) return stateFence
  if (!sharedOk && folder !== null) {
    const kind = stateHome(folder, i.agentDir, threadId, false, stateFence).kind
    if (kind === 'board')
      audit?.('worker_state_shared_fallback', {
        thread: threadId,
        why: 'the kit thread-state hook has no talos-threads capability: the thread shares its lead folder BOARD.md',
      })
    else if (kind === 'shared')
      audit?.('worker_state_hook_old', {
        thread: threadId,
        why: 'the kit thread-state hook has no talos-threads capability: the state file is kept in .talos-threads, which that hook cannot put back in front of the session',
      })
  }
  return { sharedOk, stateFence }
}
