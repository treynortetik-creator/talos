// The router's side of "say why the agent stopped": builds the stop watch (stop-watch.ts) from the bridge's own pieces.
import { threadSessionMode } from '@talos-app/protocol'
import { claudeConfigDir } from '../claude-dir.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { WorkersReader } from '../worker/files.ts'
import { lastRecordUuid, type SessionErrorWatch, SINCE_SLACK_MS } from './session-error-watch.ts'
import { STOP_LINE } from './stop-reason-words.ts'
import { type StopLine, StopWatch, stopToldKey } from './stop-watch.ts'
import { turnEndedSince } from './update-resend.ts'

/** The words for a line (stop-reason-words.ts). */
export function stopLineText(name: string, l: StopLine): string {
  if (l.kind === 'question') return l.how === 'ask' ? STOP_LINE.ask(name) : STOP_LINE.text(name)
  if (l.how === 'tool') return l.exited ? STOP_LINE.toolExited(name) : STOP_LINE.tool(name)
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

/** A stop line was posted in this thread at or after `at` (the quiet notice then says nothing more about that message). */
export function stopToldSince(ctx: BridgeContext, thread: string, at: number): boolean {
  const told = Number(ctx.store.kvGet(stopToldKey(thread)) ?? Number.NaN)
  return Number.isFinite(told) && told >= at
}

export function wireStopWatch(ctx: BridgeContext, errors: SessionErrorWatch, workers: () => WorkersReader): StopWatch {
  return new StopWatch({
    claudeDir: () => claudeDirOf(ctx),
    clock: ctx.clock,
    file: () => workers().read(),
    dedicated: (t) => threadSessionMode(ctx.config.config, t) === 'dedicated',
    sinceMs: ctx.clock.now() - SINCE_SLACK_MS,
    seen: (key) => ctx.store.kvGet(key) !== undefined,
    mark: (key) => ctx.store.kvSet(key, String(ctx.clock.now())),
    ownerEndedSince: (thread, at) => turnEndedSince(ctx, thread, at),
    toldElsewhere: (thread, since) =>
      ctx.questions?.pendingFor(thread) === true || needsYouToldSince(ctx, thread, since),
    permissionPending: (thread) => ctx.permission.pendingFor(thread),
    told: (thread, session, last) => {
      if (last) ctx.store.kvSet(stopLastKey(thread), JSON.stringify({ session, last }))
    },
    errors,
    post: async (thread, line) => {
      const ref = threadRef(ctx, thread)
      await postSystemNotice(ctx, stopLineText(ref.name, line), {
        thread: ref,
        actions: [{ kind: 'open_terminal', thread }],
      })
    },
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
}
