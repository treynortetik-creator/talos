import type { WorkerThread } from '@talos-app/protocol'
import { smallText } from '../fsutil.ts'
import { agentChanged } from '../other-agents/agents.ts'
import {
  compareLaunch,
  folderMoved,
  folderOf,
  kindMoved,
  lastFolder,
  launchCheck,
  launchedRecord,
  NO_CHANGE_PENDING,
  subThreadFolderProblem,
  unreadFolder,
  wantedLaunch,
} from '../worker-lifecycle/index.ts'
import { billingSettingLine, loadedBillingSettings, SDK_SETTINGS_MAX_BYTES } from './checks.ts'
import { hadTurn } from './conversation-gone.ts'
import { buildSdkThreadOptions, type LaunchPlan, SdkOptionsRefused } from './options.ts'
import type { SdkThreadPort } from './port.ts'
import { conversationOf, type Rec } from './rec.ts'
import { isoOf, startedEntry, withSessionId } from './runner-util.ts'
import { noteSettingsPlace } from './sleep-compact.ts'

const wanted = (thread: WorkerThread) => wantedLaunch(thread, () => folderOf(thread, undefined))

type AgentOf = Pick<SdkThreadPort, 'agentOf'>
/** The owner gave the thread to another agent than the one its session has, or set another agent's thread to a terminal. */
const agentMoved = (rec: Rec, thread: WorkerThread, p: AgentOf): boolean =>
  (!!p.agentOf && agentChanged(p.agentOf(rec.id, thread.agent), rec.agent)) ||
  (rec.agent !== null && thread.inPane === true)

/** Another agent takes a new model with its next turn (other-agents/agent.ts `model`), and no effort: neither restarts its session. */
function asRun(rec: Rec, thread: WorkerThread): WorkerThread {
  const ran = rec.agent === null ? undefined : rec.entry.launched
  return ran ? { ...thread, model: ran.model, effort: ran.effort ?? null } : thread
}

export function launchChanged(rec: Rec, thread: WorkerThread, p: AgentOf): boolean {
  return (
    agentMoved(rec, thread, p) || compareLaunch(rec.entry.launched, wanted(asRun(rec, thread)), thread).kind !== 'none'
  )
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
  /** Who answers, when it is not Claude. */
  agent: string | null = null,
) {
  // a conversation is its agent's own: a change of agent leaves it, as a change of folder does
  const want = wanted(thread)
  const ran = ranFolder(rec)
  const kind = ran !== null && kindMoved(rec.entry.launched, want.project ?? null) // a project's conversation is its own too
  const moved = folderMoved(ran, want.cwd) || kind || agent !== rec.agent
  const saved = moved ? null : rec.entry.session_id
  // also when the new folder cannot be found (`moved` is false then): the start writes its name into the entry all the same;
  // and for a folder nobody wrote down, which the start takes as known
  rec.movedFrom = moved || thread.cwd !== rec.entry.cwd || rec.folderUnknown ? conversationOf(rec) : null
  const sessionId = saved ?? p.newSessionId()
  // another agent is asked for its conversation, also one whose first turn was cut: only it knows (other-agents/launch.ts tells one that is gone)
  const resume = saved !== null && (agent !== null || p.sessionSaved(thread.cwd, saved, env))
  // Claude Code deletes old transcripts (CLAUDE_KEEP_DAYS in a session Talos starts, 30 days in any other): the start below is then a blank one under the same id
  const gone = saved !== null && !resume && hadTurn(rec.entry)
  rec.agent = agent
  // kept before the start time moves, so a start that fails does not lose it
  if (gone || (resume && (agent === null || hadTurn(rec.entry)))) rec.entry = { ...rec.entry, turn_session: sessionId }
  rec.entry = startedEntry(moved ? withSessionId(rec.entry, sessionId) : rec.entry, {
    sessionId,
    cwd: thread.cwd,
    model: thread.model,
    at: isoOf(now),
  })
  return { sessionId, resume, gone }
}

export function launchChangeSettled(rec: Rec, thread: WorkerThread, now: number, p: AgentOf): boolean {
  const o = { pending: false, now: now / 1000, real: () => folderOf(thread, undefined) }
  return agentMoved(rec, thread, p) || launchCheck(rec, asRun(rec, thread), o) !== null
}

/** What this start is made from, for the later comparison with the thread's settings. */
export function noteLaunched(rec: Rec, thread: WorkerThread, cwd: string): void {
  const launched = launchedRecord(thread, cwd)
  rec.entry = { ...rec.entry, launched }
  rec.folderUnknown = false
  rec.launchChange = NO_CHANGE_PENDING
  rec.parkAfterTurn = null
}

export function checkedSessionOptions(plan: LaunchPlan, thread: WorkerThread, rec: Rec, p: SdkThreadPort) {
  noteLaunched(rec, thread, plan.cwd)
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

/** The talos-app server as the session's own MCP file starts it (what a company's server rules are matched against). */
export function talosServerOf(
  options: { extraArgs?: Record<string, string | null> },
  readFile: (p: string) => string | null = (p) => smallText(p, SDK_SETTINGS_MAX_BYTES),
): { command?: unknown; args?: unknown; env?: { TALOS_AGENT_DIR?: unknown } } | undefined {
  try {
    const file = options.extraArgs?.['mcp-config']
    return file ? JSON.parse(readFile(file) ?? '{}').mcpServers?.['talos-app'] : undefined
  } catch {
    return undefined
  }
}
