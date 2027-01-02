// A request from Main's permission-mode service, after consent. The guarded host directory is
// the same one Main uses. No command, tool call or stream message from a worker enters here.
import { Database } from 'bun:sqlite'
import { unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AGENT_REQUEST_MIN_GAP_MS, AgentConfig, type FleetModeT, otherAgent, ThreadId, Ulid } from '@talos-app/protocol'
import { readJsonFile } from '../fsutil.ts'
import { configuredFleetMode, isNarrower, landingMode, parseFleetMode } from '../peer/fleet-mode.ts'
import { readSmallFile } from '../small-file.ts'
import { type LiveMode, mainModeLabels } from '../supervisor/main-permission-state.ts'
import { configuredRuntime, readSdkDefault, sdkDesktopPath } from './default-runtime.ts'
import { mainModeNow } from './no-card.ts'
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'

export type ThreadTarget = { thread: string; session: string; started: string }
export const threadPermissionPath = (home: string) => join(home, 'sdk-host-requests', '.thread-permission')
const stopped = 'That chat stopped or restarted. Ask again.'
const blocked = 'That permission setting isn’t available for this chat.'

/** A lead may already have picked up a job under a tighter limit. */
function jobsAllow(home: string, thread: string, mode: LiveMode): boolean {
  const db = new Database(join(home, 'history.sqlite'), { readonly: true })
  try {
    const jobs = db
      .query<{ mode_limit: string | null }, [string]>(
        "SELECT mode_limit FROM fleet_jobs WHERE thread = ? AND dir = 'in' AND answered_at IS NULL",
      )
      .all(thread)
    return jobs.every((job) => landingMode(job.mode_limit, mode).ok)
  } finally {
    db.close()
  }
}

/** Auto in a chat is Main's mode of the moment (no-card.ts): under a stricter Main, or one in a window of its own, it would do nothing. */
export function autoRefusal(home: string): string | undefined {
  const main = mainModeNow(home)
  return main === 'auto' || main === 'bypassPermissions'
    ? undefined
    : 'A chat can use Auto only while your main chat runs in the background on Auto or Bypass all.'
}

/** A chat never asks less than Main: on this computer's setting, and on the mode Main runs in now. */
export function bypassRefusal(home: string, policy: FleetModeT | undefined): string | undefined {
  const main = mainModeNow(home)
  return !policy ||
    isNarrower(policy, 'bypassPermissions') ||
    (main !== undefined && !landingMode(main, 'bypassPermissions').ok)
    ? 'A chat can use Bypass all only while your main chat does.'
    : undefined
}

/** Read the lock and the launch policy again after any asynchronous company check. */
function refusal(home: string, rec: Rec, mode: LiveMode): string | undefined {
  const parsed = AgentConfig.safeParse(readJsonFile(join(home, 'config.json')))
  if (!parsed.success || parsed.data.settings_lock) return 'The settings are locked or could not be read.'
  const config = parsed.data
  const thread = config.threads.find((t) => t.id === rec.id)
  if (
    !thread ||
    otherAgent(thread) !== undefined ||
    configuredRuntime(config, thread, readSdkDefault(config, sdkDesktopPath(home))) !== 'sdk'
  )
    return stopped
  const launch = rec.permission
  const current = parseFleetMode(rec.mode)
  if (!launch || !current || isNarrower(current, 'default')) return blocked
  if (mode === 'default') return // Ask me can only narrow
  if (mode === 'auto') {
    const off = autoRefusal(home)
    if (off) return off
  } else {
    if (!launch.bypass) return blocked
    const off = bypassRefusal(
      home,
      configuredFleetMode(home, homedir(), () => config),
    )
    if (off) return off
  }
  if ((launch.lead || thread.session_opts?.fleet_lead) && !jobsAllow(home, rec.id, mode))
    return 'A job from another computer needs the current permissions. Try again when it finishes.'
}

export async function applyThreadPermission(
  p: SdkThreadPort,
  recs: ReadonlyMap<string, Rec>,
  mine: (rec: Rec) => boolean,
  save: (rec: Rec) => boolean,
): Promise<void> {
  const home = p.homePaths.home
  const file = threadPermissionPath(home)
  const raw = readSmallFile(file, 4096)
  if (raw.kind === 'absent') return
  unlinkSync(file)
  if (raw.kind !== 'data') return
  const r = JSON.parse(raw.text)
  const id = ThreadId.safeParse(r?.target?.thread)
  if (!id.success || r.v !== 1 || r.action !== 'set_permission_mode' || !Ulid.safeParse(r.control_id).success) return
  const mode =
    r.mode === 'ask' ? 'default' : r.mode === 'auto' ? 'auto' : r.mode === 'bypass' ? 'bypassPermissions' : undefined
  const rec = recs.get(id.data)
  const q = rec?.q
  const launch = rec?.permission
  const tell = (text: string) => p.post(id.data, text).then(() => undefined)
  const valid = () => {
    const age = p.clock.now() - r.ts
    return (
      typeof r.ts === 'number' &&
      Date.parse(r.target.started) <= r.ts &&
      age >= 0 &&
      age <= AGENT_REQUEST_MIN_GAP_MS &&
      rec &&
      mine(rec) &&
      rec.q === q &&
      rec.permission === launch &&
      rec.agent === null &&
      !rec.ending &&
      (rec.state === 'running' || rec.state === 'idle') &&
      rec.entry.session_id === r.target.session &&
      rec.entry.started_at === r.target.started
    )
  }
  if (!rec || !q || !valid()) return tell(stopped)
  if (!mode || !launch || !q.setPermissionMode || launch.changing) return tell(blocked)
  launch.changing = true
  try {
    const rule = await launch.check(mode)
    if (!valid()) return tell(stopped)
    if (rule) return tell(rule)
    if (mode !== 'default' && !p.sealOk()) return tell(blocked)
    // A fleet arrival must not rely on the earlier mode while the SDK is changing it.
    if (!save(rec)) return tell(blocked)
    const why = refusal(home, rec, mode)
    if (why) return tell(why)
    // If the control channel fails, we can no longer vouch for the earlier mode.
    delete rec.reportedMode
    delete launch.started
    // Claude Code's own Auto is off in every thread (worker-spec.ts), so it refuses that mode. A thread on Auto runs in `default`,
    // and Talos leaves out the cards (no-card.ts).
    const own = mode === 'auto' ? 'default' : mode
    await q.setPermissionMode(own)
    if (rec.q !== q || rec.permission !== launch || !mine(rec)) return tell(stopped)
    rec.mode = rec.reportedMode = own
    delete launch.own
    if (mode === 'bypassPermissions') delete launch.chosen
    else launch.chosen = mode
    return tell(`This chat will use ${mainModeLabels[mode]} until it stops or restarts.`)
  } catch {
    return tell('This chat could not change its permissions.')
  } finally {
    launch.changing = false
    if (rec.q === q && rec.permission === launch && mine(rec)) save(rec)
  }
}
