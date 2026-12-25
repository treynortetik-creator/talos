import type { WorkerThread } from '@talos-app/protocol'
import {
  compareLaunch,
  folderMoved,
  folderOf,
  lastFolder,
  launchCheck,
  launchedRecord,
  NO_CHANGE_PENDING,
  subThreadFolderProblem,
  unreadFolder,
  wantedLaunch,
} from '../worker-lifecycle/index.ts'
import { billingSettingLine, loadedBillingSettings } from './checks.ts'
import { hadTurn } from './conversation-gone.ts'
import { buildSdkThreadOptions, type LaunchPlan, SdkOptionsRefused } from './options.ts'
import type { SdkThreadPort } from './port.ts'
import { conversationOf, type Rec } from './rec.ts'
import { isoOf, startedEntry, withSessionId } from './runner-util.ts'
import { noteSettingsPlace } from './sleep-compact.ts'

const wanted = (thread: WorkerThread) => wantedLaunch(thread, () => folderOf(thread, undefined))

export function launchChanged(rec: Rec, thread: WorkerThread): boolean {
  return compareLaunch(rec.entry.launched, wanted(thread), thread).kind !== 'none'
}

/** The folder this thread's conversation ran in; null: it has none, or nobody wrote it down. */
export const ranFolder = (rec: Rec): string | null => (rec.folderUnknown ? null : lastFolder(rec.entry))

/** Why this thread's folder is not known, so nothing starts and its conversation is kept (worker-launch.ts); null: go on. */
export function folderProblem(rec: Rec, thread: WorkerThread): string | null {
  const why = subThreadFolderProblem(thread)
  if (why) return why
  const last = ranFolder(rec)
  return unreadFolder(thread, last, folderMoved(last, folderOf(thread, undefined)))
}

export function prepareSession(
  rec: Rec,
  thread: WorkerThread,
  p: SdkThreadPort,
  env: Record<string, string>,
  now: number,
) {
  const moved = folderMoved(ranFolder(rec), wanted(thread).cwd)
  const saved = moved ? null : rec.entry.session_id
  // also when the new folder cannot be found (`moved` is false then): the start writes its name into the entry all the same;
  // and for a folder nobody wrote down, which the start takes as known
  rec.movedFrom = moved || thread.cwd !== rec.entry.cwd || rec.folderUnknown ? conversationOf(rec) : null
  const sessionId = saved ?? p.newSessionId()
  const resume = saved !== null && p.sessionSaved(thread.cwd, saved, env)
  // Claude Code deletes old transcripts (CLAUDE_KEEP_DAYS in a session Talos starts, 30 days in any other): the start below is then a blank one under the same id
  const gone = saved !== null && !resume && hadTurn(rec.entry)
  // kept before the start time moves, so a start that fails does not lose it
  if (gone || resume) rec.entry = { ...rec.entry, turn_session: sessionId }
  rec.entry = startedEntry(moved ? withSessionId(rec.entry, sessionId) : rec.entry, {
    sessionId,
    cwd: thread.cwd,
    model: thread.model,
    at: isoOf(now),
  })
  return { sessionId, resume, gone }
}

export function launchChangeSettled(rec: Rec, thread: WorkerThread, now: number): boolean {
  return launchCheck(rec, thread, { pending: false, now: now / 1000, real: () => folderOf(thread, undefined) }) !== null
}

export function checkedSessionOptions(plan: LaunchPlan, thread: WorkerThread, rec: Rec, p: SdkThreadPort) {
  const launched = launchedRecord(thread, plan.cwd)
  rec.entry = { ...rec.entry, launched }
  rec.folderUnknown = false
  rec.launchChange = NO_CHANGE_PENDING
  rec.parkAfterTurn = null
  const options = buildSdkThreadOptions(plan, { audit: p.audit.bind(p), ...p.options, fleetLead: !!thread.fleetLead })
  noteSettingsPlace(rec, options, plan)
  // a key, provider or endpoint setting in any settings source the child loads bills per token: refused (the owner's file stays as is)
  const billing = loadedBillingSettings({
    env: options.env ?? {},
    managedSetting: options.extraArgs?.['managed-settings'],
    cwd: plan.cwd,
    sources: options.settingSources ?? [],
    planSettings: plan.settingsJSON,
    ...(p.options?.readFile ? { readFile: p.options.readFile } : {}),
  })
  if (billing.length > 0) {
    p.audit('sdk_billing_refused', { thread: rec.id, vars: billing.join(',') })
    if (!rec.warm) void p.post(rec.id, billingSettingLine(billing)).catch(() => undefined)
    throw new SdkOptionsRefused(`a key or provider setting is loaded (${billing.join(', ')})`)
  }
  return options
}
