// Read the mode of the query actually handling the job. A replacement process and an
// unrecognised or absent report cannot speak for the lead.
import { type FleetModeT, MAIN_TMUX_SESSION, supervisorFresh } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { ppidViaPs } from '../permission/always-tools.ts'
import { recordedSupervisor } from '../permission/main-sdk-proof.ts'
import { processGroup, processStartTime, sameStart } from '../proc-identity.ts'
import { configuredRuntime } from '../sdk-thread/default-runtime.ts'
import { liveSdkWorker } from '../sdk-thread/live-worker.ts'
import { readMainLive } from '../sdk-thread/main-ask-proof.ts'
import { boxAtColumn0, strangeRowUnder } from '../supervisor/box-frame.ts'
import { inputBox, stripEscapes } from '../supervisor/screen.ts'
import { readNonce, WorkersReader, workerAwaitingLaunch } from '../worker/files.ts'
import { parseFleetMode } from './fleet-mode.ts'

const FOOTER_MODES: Record<string, FleetModeT> = {
  '⏸ manual mode on': 'default',
  '⏸ plan mode on': 'plan',
  '⏵⏵ accept edits on': 'acceptEdits',
  '⏵⏵ auto mode on': 'auto',
  '⏵⏵ bypass permissions on': 'bypassPermissions',
}

function footerMode(rows: string[] | null): FleetModeT | undefined {
  if (!rows) return
  const plain = rows.map(stripEscapes)
  const box = inputBox(plain)
  if (!box || !boxAtColumn0(plain, box) || strangeRowUnder(plain, box[1]) !== null) return
  const modes = new Set<FleetModeT>()
  let shortcuts = false
  for (const row of plain.slice(box[1] + 1)) {
    const parts = row
      .trim()
      .split(/\s{2,}| · /)
      .map((part) => part.split(' (shift+tab')[0] ?? '')
    const head = parts[0] ?? ''
    // Agent panel rows can contain arbitrary task text. Only a mode or the shortcuts hint can introduce a mode row.
    if (head === '? for shortcuts') shortcuts = true
    else if (!Object.hasOwn(FOOTER_MODES, head)) continue
    for (const part of parts) {
      const mode = FOOTER_MODES[part]
      if (Object.hasOwn(FOOTER_MODES, part) && mode) modes.add(mode)
    }
  }
  if (modes.size) return modes.size === 1 ? [...modes][0] : undefined
  return shortcuts ? 'default' : undefined
}

export async function activeFleetMode(ctx: BridgeContext, lead: string | undefined): Promise<FleetModeT | undefined> {
  const { home } = ctx.paths
  const sender = ctx.worker
  const ours = (pid: number) =>
    !sender ||
    (lead !== undefined &&
      sender.thread === lead &&
      processGroup(process.pid) === pid &&
      !!ctx.env.workerNonce &&
      readNonce(home, lead) === ctx.env.workerNonce)
  let session = MAIN_TMUX_SESSION
  let pid: number | undefined
  if (lead) {
    const config = ctx.config.thread(lead)
    if (!config) return
    if (configuredRuntime(ctx.config.config, config, ctx.config.sdkDefault) === 'sdk') {
      const worker = liveSdkWorker(home, lead, ctx.clock.now())
      return worker.entry && ours(worker.entry.pane_pid) ? parseFleetMode(worker.raw.sdk_reported_mode) : undefined
    }
    const file = new WorkersReader(home).read()
    const pane = file?.threads[lead]
    if (
      !supervisorFresh(file, ctx.clock.now()) ||
      file?.unavailable.includes(lead) ||
      !pane ||
      pane.runtime === 'sdk' ||
      !['live', 'busy'].includes(pane.state) ||
      pane.pane_pid <= 1 ||
      !ours(pane.pane_pid)
    )
      return
    session = pane.tmux
    pid = pane.pane_pid
  } else {
    if (sender) return
    if (ctx.env.mainSdk) {
      const live = readMainLive(home)
      if (!live?.child || !live.start || !sameStart(live.start, processStartTime(live.child))) return
      const supervisor = recordedSupervisor(home, ctx.clock.now())
      return supervisor !== undefined && ppidViaPs(live.child) === supervisor
        ? parseFleetMode(live.reportedMode)
        : undefined
    }
  }
  const io = ctx.panes
  const id = await io?.livePane(session, pid)
  if (!id || !io) return
  return footerMode(await io.captureEscaped(session, id))
}

/** Use the next launch's ceiling only for a dedicated receiver known to be between queries. */
export function receiverMode(
  ctx: BridgeContext,
  lead: string | undefined,
  active: FleetModeT | undefined,
  policy: FleetModeT | undefined,
) {
  if (!policy || active || !lead) return policy && active
  const thread = ctx.config.thread(lead)
  if (!thread) return
  const runtime = configuredRuntime(ctx.config.config, thread, ctx.config.sdkDefault)
  return workerAwaitingLaunch(ctx.paths.home, lead, runtime, ctx.clock.now()) ? policy : undefined
}
