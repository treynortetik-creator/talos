// Whether main's session or a thread's own session is doing something right now, and which folder each runs in. A job with
// several steps looks here before it goes on (step-jobs/service.ts). A session that was just handed a message counts as
// working until its turn shows; a state Talos cannot read is "unknown".

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { supervisorFresh, ThreadSessionOpts, type WorkerEntryT } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { readJsonFile } from './fsutil.ts'
import { agentDirFromEnv } from './last-good.ts'
import { MAIN_LIVE_FILE, MAIN_TURN_FILE, sdkMainState, withSdkMainTurn } from './main-wake.ts'
import { keptForSession } from './notify.ts'
import type { OwnTimer } from './sdk-thread/cron-hook.ts'
import { readSdkWorkersRaw } from './sdk-thread/store.ts'
import { refuseWhenStopping } from './stopping.ts'
import { cutMarkerFresh } from './supervisor/main-continuation.ts'
import { WorkersReader } from './worker/files.ts'
import { WorkerStore } from './worker/store.ts'

type SessionActivity = { state: 'busy' } | { state: 'idle' } | { state: 'unknown' }

/** Worker states in which its session is doing something, or about to. */
const WORKER_BUSY = new Set(['busy', 'starting', 'parking', 'stopping'])

// for folders only: a file's real path goes through realFileSync (real-file.ts), as realpath can name a hard-linked file by another of its names
/** A folder as the file system names it (links resolved), so folders given different ways compare equal. */
function realFolder(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    const up = dirname(p)
    return up === p ? resolve(p) : join(realFolder(up), basename(p)) // not there (yet): its nearest real parent
  }
}

/** What the live main bridge puts on the context: main's agent folder, and the hand-overs made a moment ago. */
export type MainSession = {
  /** Main's agent folder; undefined when it is not known. */
  folder(): string | undefined
  handOvers: HandOvers
}

/** `given` names the folder (a test, or none); production reads TALOS_AGENT_DIR, which install-mcp records. */
export function mainSession(opts: { agentDir?: string | undefined } | undefined): MainSession {
  const given = opts && 'agentDir' in opts ? opts.agentDir : agentDirFromEnv(process.env)
  // links resolved once: a folder given through a link still matches the same folder
  const agentDir = given === undefined ? undefined : realFolder(given)
  return { folder: () => agentDir, handOvers: new HandOvers() }
}

/** The folder a thread's worker runs in: where it was started when it is running, else where it would start. */
export function workerFolder(
  ctx: BridgeContext,
  file: { threads: Partial<Record<string, WorkerEntryT>> } | null | undefined,
  lead: string,
): string | undefined {
  const entry = file?.threads[lead]
  if (entry && (entry.state === 'live' || entry.state === 'busy')) return entry.launched?.cwd ?? entry.cwd
  const opts = ThreadSessionOpts.safeParse(ctx.config.thread(lead)?.session_opts ?? {})
  return (opts.success ? opts.data.cwd : undefined) ?? ctx.mainSession?.folder()
}

/** Marks a hand-over into `folder` as just made: its session counts as working until its turn shows. */
export function noteHandOver(ctx: BridgeContext, folder: 'main' | { worker: string | undefined }): void {
  const main = ctx.mainSession
  if (main)
    main.handOvers.note(folder === 'main' ? main.folder() : folder.worker, ctx.clock.now(), ctx.mod.turnStarts())
}

/** Right before a hand-over: a stopping bridge hands nothing over, else the session counts as working from now. */
export function handOver(ctx: BridgeContext, folder: 'main' | { worker: string | undefined }): void {
  refuseWhenStopping(ctx)
  noteHandOver(ctx, folder)
}

/** How long after a hand-over a session counts as working, whatever it reports: its turn may not show yet. */
const HAND_OVER_BUSY_MS = 15_000

/** The last hand-over into each folder, and how many turns the main session had started at that moment. */
class HandOvers {
  private readonly last = new Map<string, { at: number; turns: number }>()

  /** `turns`: the main session's turn starts so far, at the hand-over. */
  note(folder: string | undefined, at: number, turns: number): void {
    if (folder) this.last.set(realFolder(folder), { at, turns })
  }

  recent(folder: string | undefined, now: number): { at: number; turns: number } | undefined {
    if (!folder) return undefined
    const h = this.last.get(realFolder(folder))
    return h && now - h.at < HAND_OVER_BUSY_MS ? h : undefined
  }
}

export function mainActivity(ctx: BridgeContext): SessionActivity {
  // the merged reading the app is shown: the SDK's busy flag wins over the mod's
  const sdk = ctx.env.mainSdk ? sdkMainState(ctx.paths.home, ctx.clock.now())?.state : undefined
  const st = withSdkMainTurn(ctx.mod.liveState(), sdk)
  // a message handed over a moment ago: busy until a turn has started since and the session is idle again (a message
  // queued behind a running turn is not released by that turn's end, which started before it)
  const handed = ctx.mainSession?.handOvers.recent(ctx.mainSession.folder(), ctx.clock.now())
  if (handed && !(st && !st.busy && ctx.mod.turnStarts() > handed.turns)) return { state: 'busy' }
  if (!st) return { state: 'unknown' }
  if (st.busy || st.compacting) return { state: 'busy' }
  return { state: 'idle' }
}

/** Work a thread's session runs beside its turns. Of one that is up only: one that is down keeps the names of what its end cut off (sdk-thread/lost-work.ts). */
export const worksBeside = (home: string, id: string, t: WorkerEntryT | undefined): boolean =>
  t?.state === 'live' &&
  ((readSdkWorkersRaw(home).threads?.[id]?.sdk_background as unknown[] | undefined)?.length ?? 0) > 0

/** Main is in a turn, about to start one, or has work running beside it. What cannot be read counts as working. */
function mainWorks(ctx: BridgeContext): boolean {
  const { home } = ctx.paths
  const main = mainActivity(ctx).state
  // the SDK host removes this file only after Main's process is gone
  const noMain = main === 'unknown' && ctx.env.mainSdk === true && !existsSync(join(home, MAIN_LIVE_FILE))
  return (main !== 'idle' && !noMain) || sdkMainState(home, ctx.clock.now())?.tasks === true
}

/** The same for one session: a thread's own, or Main (null). */
export function sessionWorks(ctx: BridgeContext, lead: string | null): boolean {
  if (lead === null) return mainWorks(ctx)
  if (workerActivity(ctx, lead).state !== 'idle') return true
  return worksBeside(ctx.paths.home, lead, new WorkersReader(ctx.paths.home).read()?.threads[lead])
}

/** A restart cut the turn of Main, or of the thread `lead`, and the session is to go on with it once it is up. */
export function cutWorkGoesOn(ctx: BridgeContext, lead?: string): boolean {
  const { home } = ctx.paths
  if (lead === undefined) {
    const cut = readJsonFile<{ stopped?: boolean; at?: unknown }>(join(home, MAIN_TURN_FILE))
    return !!cut && !cut.stopped && cutMarkerFresh(cut.at, ctx.clock.now())
  }
  const file = new WorkersReader(home).read()
  const entry = file?.threads[lead]
  if (!file || !entry) return false
  // while the supervisor is away its file still has the turn as running
  return entry.cut_turn?.goes_on === true || (WORKER_BUSY.has(entry.state) && !supervisorFresh(file, ctx.clock.now()))
}

/** The one-shot timers a session on the SDK set itself (ScheduleWakeup), as its process last wrote them down. Undefined: it has not named them yet, or is not up. */
export function ownTimers(ctx: BridgeContext, lead?: string): OwnTimer[] | undefined {
  const { home } = ctx.paths
  const timers =
    lead === undefined
      ? readJsonFile<{ timers?: unknown }>(join(home, MAIN_LIVE_FILE))?.timers
      : readSdkWorkersRaw(home).threads?.[lead]?.sdk_timers
  return Array.isArray(timers) ? timers.filter((t) => typeof t?.id === 'string' && Number.isFinite(t.at)) : undefined
}

/** The same for every session: none works. */
export function allQuiet(ctx: BridgeContext): boolean {
  if (mainWorks(ctx)) return false
  const { home } = ctx.paths
  const file = new WorkersReader(home).read()
  if (!file) return true
  const works = ([id, t]: [string, WorkerEntryT | undefined]) =>
    t && (WORKER_BUSY.has(t.state) || worksBeside(home, id, t))
  return !file.unavailable.length && !Object.entries(file.threads).some(works)
}

export function workerActivity(ctx: BridgeContext, lead: string): SessionActivity {
  const file = new WorkersReader(ctx.paths.home).read()
  if (ctx.mainSession?.handOvers.recent(workerFolder(ctx, file, lead), ctx.clock.now())) return { state: 'busy' }
  // a supervisor that stopped writing, or an entry this build cannot read: its last state may be long gone
  if (!file || !supervisorFresh(file, ctx.clock.now()) || !file.supervisor.workers_supported)
    return { state: 'unknown' }
  if (file.unavailable.includes(lead)) return { state: 'unknown' }
  const entry: WorkerEntryT | undefined = file.threads[lead]
  if (entry && WORKER_BUSY.has(entry.state)) return { state: 'busy' }
  // a message routed to it and not picked up yet: its turn is about to start. (A held wake is not that: it waits for a session that
  // is not running, and says nothing about a turn.)
  if (new WorkerStore(ctx.store.db).waiting(lead).some((r) => !keptForSession(r.notification))) return { state: 'busy' }
  return { state: 'idle' }
}
