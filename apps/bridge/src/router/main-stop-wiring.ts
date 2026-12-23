// The router's side of "say why the main agent stopped": builds the main stop watch (main-stop.ts) from the bridge's own pieces.
// Main's session is the mod's (ctx.mod.liveState()) while the mod is live. Otherwise it is the record of a permission hook that the relay
// proved is Main's own (permission/relay.ts calls `noteMainSession`): it names the claude process that made it, and is read only while that
// same claude is the session this bridge serves, so a restarted or replaced Main never reads an old session's transcript.
import { claudeConfigDir } from '../claude-dir.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { type MainLine, MainStopWatch, type MainTarget } from './main-stop.ts'
import { claimMainStop } from './main-stop-claim.ts'
import { lastConversationRecord, readEnd, SINCE_SLACK_MS } from './session-error-watch.ts'
import { LONG_TOOL_CAP_MS } from './stop-reason.ts'
import { MAIN_AGENT, MAIN_ERROR_LINE, MAIN_SDK_ERROR_LINE, STOP_LINE } from './stop-reason-words.ts'
import { findTranscript, pathInProjects } from './worker-context.ts'

const TARGET_KEY = 'main_session'
const DECLINED_KEY = 'main_declined'
const LAST_KEY = 'main_stop_last'
const PROMPT_KEY = 'main_prompt_open'
/** A session id as Claude Code writes it (the same shape the hub's hook line allows). */
const ID = /^[A-Za-z0-9_-]{1,100}$/

/** The words for Main's line (stop-reason-words.ts). Signed out, and a question that is only the end of the terminal text, have none. `sdk`: Main runs on the SDK. */
export function mainLineText(l: MainLine, sdk: boolean): string {
  if (l.kind === 'question') return STOP_LINE.ask(MAIN_AGENT)
  if (l.kind === 'stuck')
    return l.how === 'repeat' ? STOP_LINE.repeat(MAIN_AGENT, l.count ?? 0) : STOP_LINE.tool(MAIN_AGENT, l.windowMs)
  const e = l.error.kind
  const words = sdk ? MAIN_SDK_ERROR_LINE : MAIN_ERROR_LINE
  if (e === 'refusal') return words.refusal
  if (e === 'too_big' || e === 'servers' || e === 'rate') return words[e]
  return words.other(l.error.what ?? 'unknown')
}

/**
 * Remembers Main's session and transcript path from one of its hook requests. The caller (relay.ts) has proved the hook is Main's own and
 * made by `claudePid`. A different session id replaces the record whole (no old path is kept).
 */
export function noteMainSession(
  ctx: BridgeContext,
  claudePid: number,
  session: string | undefined,
  path: string | undefined,
): void {
  if (!session || !ID.test(session)) return
  try {
    const was = readRecord(ctx)
    const keep = was?.session === session && was.pid === claudePid ? was.path : undefined
    const kept = path ?? keep
    ctx.store.kvSet(TARGET_KEY, JSON.stringify({ session, pid: claudePid, ...(kept ? { path: kept } : {}) }))
  } catch (err) {
    ctx.log.warn('main session not remembered', { error: (err as Error).message })
  }
}

/** The relay declined a prompt of Main's (it waits at Main's terminal): the step is held until the transcript moves, for 30 minutes at most (main-stop.ts). Kept with the session it was for. */
export function noteMainDeclined(ctx: BridgeContext, session: string | undefined): void {
  try {
    ctx.store.kvSet(DECLINED_KEY, JSON.stringify({ at: ctx.clock.now(), ...(session ? { session } : {}) }))
  } catch (err) {
    ctx.log.warn('main declined prompt not remembered', { error: (err as Error).message })
  }
}

type Record_ = { session: string; pid: number; path?: string }
function readRecord(ctx: BridgeContext): Record_ | undefined {
  try {
    const t = JSON.parse(ctx.store.kvGet(TARGET_KEY) ?? 'null') as {
      session?: unknown
      pid?: unknown
      path?: unknown
    } | null
    if (typeof t?.session !== 'string' || !ID.test(t.session) || typeof t.pid !== 'number') return undefined
    return { session: t.session, pid: t.pid, ...(typeof t.path === 'string' ? { path: t.path } : {}) }
  } catch {
    return undefined
  }
}

/** Main's session now: the mod's while it is live (and any hook record is dropped), else a hook record made by this very claude. */
/**
 * The mod's prompt events for Main (bridge.ts feeds them): a permission prompt is open at Main's terminal from `prompt_open` to
 * `prompt_closed`, and the step it holds is not stuck. A closed event, or two hours, ends it (a lost close must not silence a stall for good).
 */
export function notePromptEvent(ctx: BridgeContext, e: { type: string }): void {
  try {
    if (e.type === 'prompt_open') ctx.store.kvSet(PROMPT_KEY, String(ctx.clock.now()))
    else if (e.type === 'prompt_closed') ctx.store.kvDelete(PROMPT_KEY)
  } catch (err) {
    ctx.log.warn('main prompt event not kept', { error: (err as Error).message })
  }
}

function promptOpen(ctx: BridgeContext): boolean {
  const at = Number(ctx.store.kvGet(PROMPT_KEY) ?? Number.NaN)
  return ctx.mod.liveState() !== undefined && Number.isFinite(at) && ctx.clock.now() - at < LONG_TOOL_CAP_MS
}

export function mainTarget(ctx: BridgeContext): MainTarget | undefined {
  const live = ctx.mod.liveState()
  if (live) {
    if (ctx.store.kvGet(TARGET_KEY) !== undefined) ctx.store.kvDelete(TARGET_KEY) // the mod knows better: a record may be of an older session
    return ID.test(live.session_id) ? { session: live.session_id } : undefined
  }
  const rec = readRecord(ctx)
  if (!rec || rec.pid !== ctx.permission.mainPid()) return undefined
  return { session: rec.session, ...(rec.path ? { path: rec.path } : {}) }
}

const claudeDirOf = (ctx: BridgeContext): string | undefined => {
  try {
    return claudeConfigDir(ctx.env.userHome, ctx.env.claudeConfigDir)
  } catch {
    return undefined // a CLAUDE_CONFIG_DIR that is not absolute: nothing to read
  }
}

/**
 * Was Main told a stop line about the stop it is at now (the same session, and its transcript's last record still the one the line was
 * about)? The needs-you notice then says nothing: the owner already knows Main waits.
 */
export function mainStopLineStillCurrent(ctx: BridgeContext): boolean {
  let told: { session?: unknown; last?: unknown }
  try {
    told = JSON.parse(ctx.store.kvGet(LAST_KEY) ?? 'null') ?? {}
  } catch {
    return false
  }
  const target = mainTarget(ctx)
  const dir = claudeDirOf(ctx)
  if (typeof told.session !== 'string' || typeof told.last !== 'string' || !dir || target?.session !== told.session)
    return false
  const named = target.path ? pathInProjects(dir, target.path) : undefined
  const path = named ?? findTranscript(dir, target.session)
  const r = path ? readEnd(path, 1024 * 1024) : undefined
  return r !== undefined && lastConversationRecord(r.lines)?.uuid === told.last
}

export function wireMainStop(ctx: BridgeContext): MainStopWatch {
  ctx.mod.onEvent((e) => notePromptEvent(ctx, e))
  const where = () => ctx.config.config.default_thread
  return new MainStopWatch({
    claudeDir: () => claudeDirOf(ctx),
    clock: ctx.clock,
    target: () => mainTarget(ctx),
    busy: () => {
      const s = ctx.mod.liveState()
      return s?.busy === true || s?.compacting === true
    },
    sinceMs: ctx.clock.now() - SINCE_SLACK_MS,
    claim: (key) => claimMainStop(ctx.store.db, key, ctx.clock.now()),
    seen: (key) => ctx.store.kvGet(key) !== undefined,
    mark: (key) => ctx.store.kvSet(key, String(ctx.clock.now())),
    held: () => ctx.permission.pendingFor(where()) || promptOpen(ctx),
    declinedAt: () => {
      try {
        const d = JSON.parse(ctx.store.kvGet(DECLINED_KEY) ?? 'null') as { at?: unknown; session?: unknown } | null
        // a decline made for another session (a restart, /clear) is not this Main's
        if (typeof d?.at !== 'number' || typeof d.session !== 'string' || d.session !== mainTarget(ctx)?.session)
          return undefined
        return d.at
      } catch {
        return undefined
      }
    },
    toldElsewhere: (since) => {
      const last = Number(ctx.store.kvGet(`needs_notice:ask:${where()}`) ?? Number.NaN)
      return ctx.questions?.pendingFor(where()) === true || (Number.isFinite(last) && last >= since)
    },
    post: async (line, session, last) => {
      if (!ctx.config.thread(where())) return
      if (last) ctx.store.kvSet(LAST_KEY, JSON.stringify({ session, last }))
      try {
        await postSystemNotice(ctx, mainLineText(line, ctx.env.mainSdk === true), {
          thread: threadRef(ctx, where()),
          actions: [{ kind: 'open_terminal', thread: 'main' }],
        })
      } catch (err) {
        ctx.log.warn('main stop line not posted', { error: (err as Error).message })
      }
    },
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
}
