// What the app's status line needs from one thread's workers.json entry (the fields the supervisor writes for "status that
// tells the truth"), shaped for `workers.status`. The same entry feeds Main's `thread_session status` tool, so the two agree.
import { join } from 'node:path'
import {
  cleanClaudeMenu,
  type Host,
  MAIN_RESTART_CHECK_FILE,
  MAIN_RESTART_CHECK_MAX_BYTES,
  MAIN_RESTART_CHECK_MAX_FUTURE_MS,
  MAIN_RESTART_CHECK_STALE_MS,
  MainRestartCheckFile,
  NEEDS_YOU_MAC_PLACE,
  NEEDS_YOU_MAIN_SDK_LIMIT,
  NEEDS_YOU_MAIN_SDK_SIGN_IN,
  NEEDS_YOU_OTHER_PROMPT,
  NEEDS_YOU_USAGE_LIMIT,
  needsYouStep,
  type StatusNeedsYouT,
  type ThreadRuntimeT,
  WORKER_NEEDS_YOU_KINDS,
  type WorkerEntryT,
  type WorkerNeedsYouT,
  type WorkerStatusItemT,
} from '@talos-app/protocol'
import { machineName } from '../owner-words.ts'
import { ownerHost } from '../platform.ts'
import { readRegularFile } from '../safe-open.ts'
import { goneFolder } from '../sdk-thread/folder-gone.ts'
import { messageStartsAgain, startDetail, startWhy } from './start-why.ts'

const HOUR_MS = 60 * 60_000
const KNOWN: ReadonlySet<string> = new Set(WORKER_NEEDS_YOU_KINDS)

type Line = Pick<WorkerStatusItemT, 'needs_you' | 'stopped_why' | 'started_at' | 'turn_started_at' | 'restarts_1h'>

export function workerStatusItem(thread: string, runtime: ThreadRuntimeT, e: WorkerEntryT | undefined, now: number) {
  const item: WorkerStatusItemT = { thread_id: thread, runtime, state: e?.state ?? 'off' }
  if (!e) return item
  if (e.model) item.model = e.model
  if (e.cwd) item.cwd = e.cwd
  if (e.last_turn_at) item.last_turn_at = e.last_turn_at
  if (e.parked_at) item.parked_at = e.parked_at
  if (e.error) {
    item.error = e.error.code
    item.error_at = e.error.at
    const gone = goneFolder(e)
    if (gone !== null)
      Object.assign(item, { folder_missing: true, cwd: gone }) // the missing one: the entry may name another
    else if (e.error.code === 'start_failed') {
      item.start_why = startWhy(e.error.detail, messageStartsAgain(e))
      const detail = startDetail(e.error.detail ?? '')
      if (detail) item.start_detail = detail
    }
  }
  return Object.assign(item, statusLine(e, now))
}

export function statusLine(e: WorkerEntryT, now: number): Line {
  const out: Line = {}
  if (e.needs_you) out.needs_you = statusNeedsYou(e.needs_you)
  if (e.stopped_why) out.stopped_why = e.stopped_why
  if (e.started_at) out.started_at = e.started_at
  if (e.turn_started_at) out.turn_started_at = e.turn_started_at
  const recent = e.restarts.filter((t) => {
    const at = Date.parse(t)
    return Number.isFinite(at) && at <= now && now - at <= HOUR_MS
  }).length
  if (recent > 0) out.restarts_1h = Math.min(recent, 10)
  return out
}

/**
 * Where the owner does a needs-you step, in this platform's words (needsYouStep's place): the Mac's own on a Mac, this computer's
 * name elsewhere (as the Linux thread notices name it: "attach on <machine>").
 */
export const ownerPlace = (host: Host = ownerHost(), machine: string = machineName()): string =>
  host === 'mac' ? NEEDS_YOU_MAC_PLACE : host === 'windows' ? 'on the PC' : `on ${machine}`

/**
 * What a session waits on, for the phone. Only a known prompt's name goes: any other kind is a screen's own title, which can
 * name a file, so it reads "a prompt" and the title stays here (Main's status tool still says it).
 */
export function statusNeedsYou(n: WorkerNeedsYouT, place: string = ownerPlace()): StatusNeedsYouT {
  const step = needsYouStep(n.kind, place)
  return {
    kind: KNOWN.has(n.kind) ? n.kind : NEEDS_YOU_OTHER_PROMPT,
    since: n.since,
    ...(step ? { step } : {}),
    ...(n.resets_at ? { resets_at: n.resets_at } : {}),
    ...(n.menu ? { menu: cleanClaudeMenu(n.menu) } : {}),
  }
}

/**
 * main-restart-check.json names a prompt with the supervisor's own labels (the Mac's DialogMatcher.Screen.label, LABEL in
 * supervisor/main-restart-check.ts); the phone gets the name it has for the same prompt, not "a prompt". Fixed words only.
 */
const MAIN_LABEL_KINDS: ReadonlyMap<string, (typeof WORKER_NEEDS_YOU_KINDS)[number]> = new Map([
  ['login expired', 'sign in'],
  [NEEDS_YOU_MAIN_SDK_SIGN_IN, 'sign in'],
  ['folder trust', 'trust this folder'],
  ['MCP server consent', 'approve a project MCP server'],
  ['bypass-permissions disclaimer', 'bypass permissions'],
  ['dev-channel warning', 'development channels'],
])

/**
 * Main's own wait, from the Mac app's main-restart-check.json: its `needs_you`, only while the file is fresh (a stopped app
 * writes nothing, and an old wait must not read as now). Never throws: any doubt is none.
 */
export function mainNeedsYou(home: string, now: number): StatusNeedsYouT | undefined {
  const buf = readRegularFile(join(home, MAIN_RESTART_CHECK_FILE), MAIN_RESTART_CHECK_MAX_BYTES)
  if (!buf) return undefined
  try {
    const p = MainRestartCheckFile.safeParse(JSON.parse(buf.toString('utf8')))
    if (!p.success || !p.data.needs_you) return undefined
    const at = Date.parse(p.data.at)
    if (!Number.isFinite(at) || at - now > MAIN_RESTART_CHECK_MAX_FUTURE_MS || now - at > MAIN_RESTART_CHECK_STALE_MS)
      return undefined
    const n = p.data.needs_you
    // SDK Main has no pane, so the usage-limit screen's step ("press Esc in its pane") is not said
    if (n.kind === NEEDS_YOU_MAIN_SDK_LIMIT) return { ...n, kind: NEEDS_YOU_USAGE_LIMIT }
    return statusNeedsYou({ ...n, kind: MAIN_LABEL_KINDS.get(n.kind) ?? n.kind })
  } catch {
    return undefined
  }
}
