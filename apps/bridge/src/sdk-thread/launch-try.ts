// One try at a session's child, taken out of runner.ts (which stays within its size): the plan, the last check, the query, the pump and the
// wait for the child's init. The runner's start calls it up to three times for one start (mcp-stall.ts: the same plan again, then talos-app
// alone); the holds, the cap, the crash check and the session's own entry are settled once, before the first try.
import type { WorkerThread } from '@talos-app/protocol'
import { launchOffOf } from '../mcp-off-list.ts'
import { askCallbacks, withoutCanUseToolShadowedWarning } from './ask-wire.ts'
import { accountSentence, initProblem } from './checks.ts'
import { withCronWatch } from './cron-hook.ts'
import type { GroupBounds } from './group.ts'
import { sdkInput } from './input.ts'
import { sayLaunchNotices } from './launch-notices.ts'
import { type StallMode, stallStep, userMcpServers } from './mcp-stall.ts'
import { SdkOptionsRefused } from './options.ts'
import type { SdkQuery, SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { applySavedResumeBoundary } from './resume-at.ts'
import { bounded, type NotifyResult, TimedOut } from './runner-util.ts'
import { spawnChild } from './session-child.ts'
import { checkedSessionOptions } from './session-launch.ts'
import type { StartFailCause } from './start-retry.ts'
import { noSteer } from './steer.ts'

/** What one try came to: a finished start, an init that did not answer while the chain may go on, or a session that is up (its generation). */
export type Launch = { result: NotifyResult } | { stalled: string[] } | { up: number; mode: StallMode }

/** What a try needs of the runner (its private steps, handed over as plain functions). */
export type TryHost = {
  p: SdkThreadPort
  bounds: GroupBounds
  /** Is this runner still the one that may go on with this start (not shutting down, not draining, still an sdk thread, still this record)? */
  mine(rec: Rec): boolean
  detached(): boolean
  fail(rec: Rec, code: string, detail: string, cause?: StartFailCause): void
  failStart(rec: Rec, detail: string, cause?: StartFailCause): Promise<void>
  say(thread: string, text: string): void
  pump(rec: Rec, q: SdkQuery, gen: number): void
}

/** `mode` `c` plans with talos-app alone. `stalled` names the user servers of the file, for the first try only. */
export async function launchTry(
  h: TryHost,
  rec: Rec,
  thread: WorkerThread,
  s: { sessionId: string; resume: boolean; env: Record<string, string> },
  mode: StallMode,
): Promise<Launch> {
  const p = h.p
  const plan = p.plan({
    thread,
    sessionId: s.sessionId,
    resume: s.resume,
    nonce: p.nonce(rec.id),
    baseEnv: s.env,
    sdk: true,
    ...(mode === 'c' ? { mcpOnlyTalos: true as const } : {}),
  })
  if ('refused' in plan) {
    const { code, detail, hookAbsent } = plan.refused
    h.fail(rec, code, detail, hookAbsent ? 'hook_missing' : undefined)
    return { result: 'failed' }
  }
  // the planner gives some lock lines once per run, so the line is said now: this try may still end before a session is up
  const { lockNote, ...told } = plan
  if (lockNote) sayLaunchNotices(p, rec.id, { lockNote })
  let options: ReturnType<typeof checkedSessionOptions>
  const input = sdkInput()
  const gen = ++rec.gen
  try {
    options = checkedSessionOptions(plan, thread, rec, p)
    // the child is spawned detached by this hook, and its pid is stored before it can say hello (spawn.ts)
    delete rec.reportedMode
    rec.mode = options.permissionMode
    options = {
      ...withCronWatch(options, rec, () => rec.gen === gen),
      ...askCallbacks(rec.asks, () => rec.gen === gen, p.audit, rec.id),
      spawnClaudeCodeProcess: (o) => {
        if (rec.gen !== gen || rec.ending || h.detached()) throw new Error('this start was replaced')
        return spawnChild(rec, o, p, h.bounds)
      },
    }
  } catch (e) {
    if (!(e instanceof SdkOptionsRefused)) throw e
    h.fail(rec, 'start_failed', e.message)
    return { result: 'failed' }
  }
  const boundary = applySavedResumeBoundary(options, plan.cwd, p, rec.id)
  if (boundary) {
    await boundary
    if (rec.gen !== gen || rec.state !== 'starting' || h.detached()) return { result: 'unavailable' }
  }
  rec.input = input
  rec.steer = noSteer()
  rec.exitedTold = false
  // the CLI plan's last check (the OS sandbox and MCP file once more), as the last step before the session starts: on every try, for its own bytes
  const refusal = plan.launch.beforeStart?.() ?? null
  if (refusal !== null) {
    h.fail(rec, 'start_failed', refusal)
    return { result: 'failed' }
  }
  let q: SdkQuery
  try {
    q = withoutCanUseToolShadowedWarning(() => p.queryFn({ prompt: input.iterable, options }))
  } catch (e) {
    await h.failStart(rec, (e as Error).message, 'launch_threw')
    return { result: 'failed' }
  }
  rec.q = q
  launchOffOf(q, p.homePaths.home) // what this session starts denied, pinned now (mcp-off-list.ts)
  h.pump(rec, q, gen)
  sayLaunchNotices(p, rec.id, told) // what this session started without: every plan carries these, so only a session that runs says them
  // the account is read BEFORE the first pointer (or a replayed turn): only the owner's own paid login goes on
  try {
    const init = (await bounded(p.clock, q.initializationResult(), h.bounds.initMs)) as
      | { claude_code_version?: string; account?: unknown }
      | undefined
    const problem = initProblem(init, {
      thread: rec.id,
      fileToken: Boolean(options.env?.CLAUDE_CODE_OAUTH_TOKEN),
      audit: p.audit,
      ...(p.pinnedClaudeVersion ? { pinned: p.pinnedClaudeVersion } : {}),
    })
    if (problem !== null) {
      if (rec.gen === gen && (rec.state === 'starting' || rec.state === 'running')) {
        p.audit('sdk_account_refused', { thread: rec.id, why: problem })
        h.say(rec.id, accountSentence(problem))
        await h.failStart(rec, `the account is not the owner's paid plan (${problem})`)
      }
      return { result: 'failed' }
    }
  } catch (e) {
    const timedOut = e instanceof TimedOut
    // an init that did not answer on a resume that waits for its MCP servers: the next try, while this start is still ours (mcp-stall.ts)
    const names = timedOut && mode === 'a' ? userMcpServers(options, p.options?.readFile) : []
    if (
      timedOut &&
      stallStep(mode, options, names) !== 'none' &&
      h.mine(rec) &&
      rec.gen === gen &&
      rec.state === 'starting'
    )
      return { stalled: names }
    if (rec.gen === gen && (rec.state === 'starting' || rec.state === 'running'))
      await h.failStart(
        rec,
        timedOut ? 'the session did not finish starting in time' : (e as Error).message,
        timedOut ? 'init_timeout' : 'init_error',
      )
    return { result: 'failed' }
  }
  return { up: gen, mode }
}
