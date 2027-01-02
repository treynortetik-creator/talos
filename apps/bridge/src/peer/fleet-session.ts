// Read the mode of the query actually handling the job. A replacement process and an
// unrecognised or absent report cannot speak for the lead.
import { type FleetModeT, MAIN_TMUX_SESSION, supervisorFresh } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { ppidViaPs } from '../permission/always-tools.ts'
import { supervisorPids } from '../permission/main-sdk-proof.ts'
import { processGroup, processStartTime, sameStart } from '../proc-identity.ts'
import { configuredRuntime } from '../sdk-thread/default-runtime.ts'
import { hostedSdkWorker } from '../sdk-thread/live-worker.ts'
import { readMainLive } from '../sdk-thread/main-ask-proof.ts'
import { readSdkWorkersRaw } from '../sdk-thread/store.ts'
import { boxAtColumn0, strangeRowUnder } from '../supervisor/box-frame.ts'
import { inputBox, stripEscapes } from '../supervisor/screen.ts'
import { readNonce, WorkersReader, workerAwaitingLaunch } from '../worker/files.ts'
import { narrower, parseFleetMode } from './fleet-mode.ts'

const FOOTER_MODES: Record<string, FleetModeT> = {
  '⏸ manual mode on': 'default',
  '⏸ plan mode on': 'plan',
  '⏵⏵ accept edits on': 'acceptEdits',
  '⏵⏵ auto mode on': 'auto',
  '⏵⏵ bypass permissions on': 'bypassPermissions',
}

/** Where reading a terminal's mode stopped. Fixed words only: it goes to the log, which never holds a row's text. */
export type FooterMiss = 'no window found' | 'no input box' | 'unknown row under the box' | 'no mode in the rows'

function footerMode(rows: string[] | null): { mode: FleetModeT } | { miss: FooterMiss } {
  if (!rows) return { miss: 'no window found' }
  const plain = rows.map(stripEscapes)
  const box = inputBox(plain)
  if (!box || !boxAtColumn0(plain, box)) return { miss: 'no input box' }
  if (strangeRowUnder(plain, box[1]) !== null) return { miss: 'unknown row under the box' }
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
  const [mode] = modes.size ? modes : shortcuts ? (['default'] as const) : []
  return mode && modes.size <= 1 ? { mode } : { miss: 'no mode in the rows' }
}

export async function activeFleetMode(
  ctx: BridgeContext,
  lead: string | undefined,
  missed?: (step: FooterMiss) => void,
): Promise<FleetModeT | undefined> {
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
      const worker = hostedSdkWorker(home, lead, ctx.clock.now())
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
      const parent = ppidViaPs(live.child)
      return parent !== undefined && supervisorPids(home, ctx.clock.now()).includes(parent)
        ? parseFleetMode(live.reportedMode)
        : undefined
    }
  }
  const io = ctx.panes
  const id = await io?.livePane(session, pid)
  const read = id && io ? footerMode(await io.captureEscaped(session, id)) : footerMode(null)
  if ('mode' in read) return read.mode
  missed?.(read.miss)
}

const LOOKS = 3
const LOOK_AGAIN_MS = 1000

/** activeFleetMode for a sender: a terminal window that could not be read is looked at again, so one bad moment does not decide. */
export async function senderFleetMode(
  ctx: BridgeContext,
  lead: string,
): Promise<{ mode?: FleetModeT | undefined; missed?: FooterMiss | undefined }> {
  for (let look = 1; ; look++) {
    let missed: FooterMiss | undefined
    const mode = await activeFleetMode(ctx, lead, (step) => {
      missed = step
    })
    // loosened in the Claude app: that is for this chat, not for a job on another computer
    const own = mode && parseFleetMode(readSdkWorkersRaw(ctx.paths.home).threads?.[lead]?.sdk_own_mode)
    if (mode || !missed || look === LOOKS) return { mode: mode && own ? narrower(mode, own) : mode, missed }
    await new Promise<void>((done) => {
      ctx.clock.setTimeout(done, LOOK_AGAIN_MS)
    })
  }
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
