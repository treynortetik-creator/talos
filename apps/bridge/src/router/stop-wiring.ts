// The router's side of "say why the agent stopped": builds the stop watch (stop-watch.ts) from the bridge's own pieces.
import { threadSessionMode } from '@talos-app/protocol'
import { claudeConfigDir } from '../claude-dir.ts'
import { realClock } from '../clock.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { WorkersReader } from '../worker/files.ts'
import { lastRecordUuid, type SessionErrorWatch, SINCE_SLACK_MS } from './session-error-watch.ts'
import { STOP_LINE } from './stop-reason-words.ts'
import { type StopAt, type StopLine, StopWatch, stopToldKey } from './stop-watch.ts'
import { turnEndedSince } from './update-resend.ts'

/** The words for a line (stop-reason-words.ts). */
export function stopLineText(name: string, l: StopLine): string {
  if (l.kind === 'question') return l.how === 'ask' ? STOP_LINE.ask(name) : STOP_LINE.text(name)
  if (l.how === 'tool') return l.exited ? STOP_LINE.toolExited(name) : STOP_LINE.tool(name, l.windowMs)
  if (l.how === 'no_reply_notice') return l.exited ? STOP_LINE.noReplyNoticeExited(name) : STOP_LINE.noReplyNotice(name)
  if (l.how === 'no_reply_stream') return STOP_LINE.noReplyStream(name)
  if (l.how === 'no_reply_tool' || l.how === 'no_reply_prompt') {
    if (l.exited) return STOP_LINE.noReplyExited(name)
    return l.how === 'no_reply_tool' ? STOP_LINE.noReplyTool(name) : STOP_LINE.noReplyPrompt(name)
  }
  return l.how === 'repeat' ? STOP_LINE.repeat(name, l.count ?? 0) : STOP_LINE.cut(name)
}

/** Did the needs-you notice (permission/needs-you-notice.ts) tell this thread something at or after `since`? No expiry. */
function needsYouToldSince(ctx: BridgeContext, thread: string, since: number): boolean {
  const last = Number(ctx.store.kvGet(`needs_notice:ask:${thread}`) ?? Number.NaN)
  return Number.isFinite(last) && last >= since
}

const stopLastKey = (thread: string) => `stop_last:${thread}`
const claudeDirOf = (ctx: BridgeContext): string | undefined => {
  try {
    return claudeConfigDir(ctx.env.userHome, ctx.env.claudeConfigDir)
  } catch {
    return undefined // a CLAUDE_CONFIG_DIR that is not absolute: nothing to read
  }
}

/**
 * Was this thread's session told a stop line about the stop it is at now (the same session, and its transcript's last record still
 * the one the line was about)? The needs-you notice then says nothing: the owner already knows it waits.
 */
export function stopLineStillCurrent(ctx: BridgeContext, thread: string): boolean {
  let told: { session?: unknown; last?: unknown }
  try {
    told = JSON.parse(ctx.store.kvGet(stopLastKey(thread)) ?? 'null') ?? {}
  } catch {
    return false
  }
  if (typeof told.session !== 'string' || typeof told.last !== 'string') return false
  const e = new WorkersReader(ctx.paths.home).read()?.threads[thread]
  const dir = claudeDirOf(ctx)
  if (!e || e.session_id !== told.session || !dir) return false
  return lastRecordUuid(dir, e.cwd, told.session) === told.last
}

const stopToldAtKey = (thread: string) => `stop_told_at:${thread}`

/** Where the session was when the owner was last told why it stopped (a stop line or an error card): its transcript's last record. */
export function noteStopRecord(ctx: BridgeContext, thread: string, session: string, last: string | undefined): void {
  ctx.store.kvSet(stopToldAtKey(thread), JSON.stringify({ session, last }))
}

/**
 * Was the owner told why this thread's session stopped at or after `at`, and is it still at that stop (the quiet notice then says
 * nothing more about that message)? Once the session has gone on (another session, or a newer last record) the telling is spent.
 * Where that cannot be read, it still counts.
 */
export function stopToldSince(ctx: BridgeContext, thread: string, at: number): boolean {
  const told = Number(ctx.store.kvGet(stopToldKey(thread)) ?? Number.NaN)
  if (!Number.isFinite(told) || told < at) return false
  let was: { session?: unknown; last?: unknown }
  try {
    was = JSON.parse(ctx.store.kvGet(stopToldAtKey(thread)) ?? 'null') ?? {}
  } catch {
    return true
  }
  if (typeof was.session !== 'string' || typeof was.last !== 'string') return true
  const e = new WorkersReader(ctx.paths.home).read()?.threads[thread]
  const dir = claudeDirOf(ctx)
  if (!e || !dir) return true
  if (e.session_id !== was.session) return false
  const now = lastRecordUuid(dir, e.cwd, was.session)
  return now === undefined || now === was.last
}

export function wireStopWatch(
  ctx: BridgeContext,
  errors: SessionErrorWatch,
  workers: () => WorkersReader,
  /** Is this line's push the turn push's (turn-push.ts)? The line is then posted silent. */
  quietLine: (thread: string, at: StopAt & { reasonAt?: number }) => boolean = () => false,
): StopWatch {
  return new StopWatch({
    claudeDir: () => claudeDirOf(ctx),
    clock: ctx.clock,
    monotonicNow: ctx.clock === realClock ? () => performance.now() : undefined,
    file: () => workers().read(),
    dedicated: (t) => threadSessionMode(ctx.config.config, t) === 'dedicated',
    sinceMs: ctx.clock.now() - SINCE_SLACK_MS,
    seen: (key) => ctx.store.kvGet(key) !== undefined,
    mark: (key) => ctx.store.kvSet(key, String(ctx.clock.now())),
    unmark: (key) => ctx.store.kvDelete(key),
    ownerEndedSince: (thread, at) => turnEndedSince(ctx, thread, at),
    toldElsewhere: (thread, since) =>
      ctx.questions?.pendingFor(thread) === true || needsYouToldSince(ctx, thread, since),
    permissionPending: (thread) => ctx.permission.pendingFor(thread),
    told: (thread, session, last) => {
      noteStopRecord(ctx, thread, session, last)
      if (last) ctx.store.kvSet(stopLastKey(thread), JSON.stringify({ session, last }))
    },
    errors,
    post: async (thread, line, at) => {
      const ref = threadRef(ctx, thread)
      const silent = quietLine(thread, { ...at, ...(line.at !== undefined ? { reasonAt: line.at } : {}) }) // decided now, before the await: the turn push may be paid right after
      await postSystemNotice(ctx, stopLineText(ref.name, line), {
        thread: ref,
        actions: [{ kind: 'open_terminal', thread }],
        ...(silent ? { silent: true } : {}),
      })
      // The card beside the line (Clear session, Retry or Dismiss) only where its buttons can work: not for a question (answered in the
      // thread), and not for a stall on a busy session (which refuses both buttons; the line's Open terminal is the remedy). The line has
      // told the owner, so a card that cannot be made is only logged.
      const cardWorks = line.kind === 'stuck' && (!at.busy || line.exited === true || line.how === 'cut')
      if (line.session && cardWorks) {
        const started = Date.parse(workers().read()?.threads[thread]?.started_at ?? '')
        try {
          await ctx.sessionErrors?.raiseStop({
            thread,
            session: line.session,
            line,
            ...(Number.isFinite(started) ? { startedAt: started } : {}),
          })
        } catch (err) {
          ctx.log.warn('stop card not made', { thread, error: (err as Error).message })
        }
      }
    },
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
}
