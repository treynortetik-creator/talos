// What a thread session's start does to its own folders before the launch: the worker's folder in the Talos home, its live state file in
// the agent folder, and the answer to Claude Code's trust question for a folder the owner chose (workers-wiring.ts).
import { ensureDir } from '../fsutil.ts'
import { workerDir } from '../worker/files.ts'
import { preAcceptFolderTrust, trustConfigFile } from './folder-trust.ts'
import { ownerChose } from './owner-folders.ts'
import { leadBoardPath, seedThreadState } from './thread-state-seed.ts'
import type { PlannerInputs } from './workers-wiring.ts'

/**
 * The worker's own folder in the Talos home, and its live state file in the agent folder (made if missing; a problem is audited
 * and never stops the start).
 */
export function prepareWorkerFolder(
  i: PlannerInputs,
  thread: { id: string; name?: string | null; cwd: string; sub?: { parentId?: string } },
  audit: PlannerInputs['audit'],
  trustFolder: string | null,
): void {
  ensureDir(workerDir(i.talosHome, thread.id))
  // a lead's state is its own BOARD.md (leadBoardPath): no file is seeded in the agent folder, where its fence denies the edit
  const seeded =
    trustFolder !== null && leadBoardPath(trustFolder)
      ? { ok: 'created' as const }
      : seedThreadState(i.agentDir, thread.id, thread.name)
  if ('problem' in seeded) audit?.('worker_state_seed_failed', { thread: thread.id, why: seeded.problem })
  if (trustFolder !== null) acceptFolderTrust(i, thread, trustFolder, audit)
}

/**
 * The owner chose this folder for the thread: Claude Code's trust question for it is answered now (folder-trust.ts), before the
 * session starts. Never the agent folder (Main's trust is first-start's). A refusal or a failure never stops the start: it is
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
    configFile: trustConfigFile(i.configHome ?? i.userHome, i.claudeDir),
    folder,
    chosen: [thread.cwd],
    home: i.userHome,
    talosHome: i.talosHome,
    agentDir: i.agentDir,
  })
  if (!r.ok) audit?.('worker_folder_trust_refused', { thread: thread.id, why: r.why })
  else if (r.wrote) audit?.('worker_folder_trust_accepted', { thread: thread.id })
}
