import type { WorkerThread } from '@talos-app/protocol'
import {
  compareLaunch,
  folderMoved,
  folderOf,
  lastFolder,
  launchCheck,
  launchedRecord,
  NO_CHANGE_PENDING,
  wantedLaunch,
} from '../worker-lifecycle/index.ts'
import { billingSettingLine, loadedBillingSettings } from './checks.ts'
import { buildSdkThreadOptions, type LaunchPlan, SdkOptionsRefused } from './options.ts'
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { isoOf, startedEntry, withSessionId } from './runner-util.ts'

const wanted = (thread: WorkerThread) => wantedLaunch(thread, () => folderOf(thread, undefined))

export function launchChanged(rec: Rec, thread: WorkerThread): boolean {
  return compareLaunch(rec.entry.launched, wanted(thread), thread).kind !== 'none'
}

export function prepareSession(
  rec: Rec,
  thread: WorkerThread,
  p: SdkThreadPort,
  env: Record<string, string>,
  now: number,
) {
  const moved = folderMoved(lastFolder(rec.entry), wanted(thread).cwd)
  const saved = moved ? null : rec.entry.session_id
  const sessionId = saved ?? p.newSessionId()
  const resume = saved !== null && p.sessionSaved(thread.cwd, saved, env)
  rec.entry = startedEntry(moved ? withSessionId(rec.entry, sessionId) : rec.entry, {
    sessionId,
    cwd: thread.cwd,
    model: thread.model,
    at: isoOf(now),
  })
  return { sessionId, resume }
}

export function launchChangeSettled(rec: Rec, thread: WorkerThread, now: number): boolean {
  return launchCheck(rec, thread, { pending: false, now: now / 1000, real: () => folderOf(thread, undefined) }) !== null
}

export function checkedSessionOptions(plan: LaunchPlan, thread: WorkerThread, rec: Rec, p: SdkThreadPort) {
  const launched = launchedRecord(thread, plan.cwd)
  rec.entry = { ...rec.entry, launched }
  rec.launchChange = NO_CHANGE_PENDING
  rec.parkAfterTurn = null
  const options = buildSdkThreadOptions(plan, { audit: p.audit.bind(p), ...p.options, fleetLead: !!thread.fleetLead })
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
    void p.post(rec.id, billingSettingLine(billing)).catch(() => undefined)
    throw new SdkOptionsRefused(`a key or provider setting is loaded (${billing.join(', ')})`)
  }
  return options
}
