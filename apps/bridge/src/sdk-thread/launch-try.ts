// One try at a session's child, taken out of runner.ts (which stays within its size): the plan, the last check, the query, the pump and the
// wait for the child's init. The runner's start calls it up to twice for one start (mcp-stall.ts: the plan, then a reduced list
// of servers); the holds, the cap, the crash check and the session's own entry are settled once, before the first try.
import type { WorkerThread } from '@talos-app/protocol'
import { companyRule } from '../company-rules.ts'
import { launchOffOf } from '../mcp-off-list.ts'
import type { AgentDriver } from '../other-agents/agent.ts'
import { launchAgent } from '../other-agents/launch.ts'
import { MainLastReply } from '../supervisor/main-last-reply.ts'
import { stopHookHasWork } from '../supervisor/main-stop-hooks.ts'
import { askCallbacks, withoutCanUseToolShadowedWarning } from './ask-wire.ts'
import { holdsBackground } from './background-tasks.ts'
import { accountSentence, initProblem } from './checks.ts'
import { withCronWatch } from './cron-hook.ts'
import type { GroupBounds } from './group.ts'
import { withHelperRules } from './helper-rules.ts'
import {
  afterSlowStart,
  mcpMissingNote,
  mcpPlan,
  type StallMode,
  skipStands,
  slowServers,
  waitForServers,
} from './mcp-stall.ts'
import { claudeInput } from './next-message.ts'
import { SdkOptionsRefused } from './options.ts'
import type { SdkQuery, SdkThreadPort } from './port.ts'
import { blocksOnMcpConnect } from './query-environment.ts'
import { forgetChild, type Rec } from './rec.ts'
import { withReplyHold } from './reply-hold.ts'
import { applySavedResumeBoundary } from './resume-at.ts'
import { bounded, type NotifyResult, TimedOut } from './runner-util.ts'
import { reapChild, sayStartFailed, spawnChild } from './session-child.ts'
import { checkedSessionOptions, talosServerOf } from './session-launch.ts'
import type { StartFailCause } from './start-retry.ts'
import { noSteer } from './steer.ts'
import { tellLaunch, tellSkipped } from './warm.ts'

/** What one try came to: a finished start, an init that did not answer while the chain may go on, or a session that is up (its generation). */
export type Launch = { result: NotifyResult } | { stalled: string[]; key: string } | { up: number; mode: StallMode }

/** What a try needs of the runner (its private steps, handed over as plain functions). */
export type TryHost = {
  p: SdkThreadPort
  bounds: GroupBounds
  /** Is this runner still the one that may go on with this start (not shutting down, not draining, still an sdk thread, still this record)? */
  mine(rec: Rec): boolean
  detached(): boolean
  draining(): boolean
  /** Is the start of generation `gen` no longer this runner's to go on with? The result to give then, else null. */
  stale(rec: Rec, gen: number): NotifyResult | null
  fail(rec: Rec, code: string, detail: string, cause?: StartFailCause): void
  failStart(rec: Rec, detail: string, cause?: StartFailCause): Promise<void>
  say(thread: string, text: string): void
  pump(rec: Rec, q: SdkQuery, gen: number): void
}

/**
 * The try, and when a resume's init waited on an MCP server that never connected, one more without those servers (mcp-stall.ts).
 * `dropped`: the servers this start found hanging.
 */
export async function launchPastStall(
  h: TryHost,
  rec: Rec,
  thread: WorkerThread,
  s: Parameters<typeof launchTry>[3] & { driver: AgentDriver | null },
) {
  if (s.driver) return { out: await launchAgent(h, rec, thread, s, s.driver), dropped: [] as string[] }
  const first = await launchTry(h, rec, thread, s, 'a')
  if (!('stalled' in first)) return { out: first, dropped: [] as string[] }
  const skip = () => ({ at: h.p.clock.now(), key: first.key, names: first.stalled })
  // a warm start waits once and says nothing: what hung it is left out of the message's start, and told there
  if (rec.warm) {
    rec.mcpSkip = { ...skip(), untold: true }
    return { out: first, dropped: [] as string[] }
  }
  const ended = await endTry(h, rec)
  if (ended) return { out: { result: ended }, dropped: [] as string[] }
  rec.mcpSkip = skip()
  const out = await launchTry(h, rec, thread, s, 'c')
  if (!('up' in out)) rec.mcpSkip = null // it was not those servers: nothing is left out next time
  return { out, dropped: first.stalled }
}

/**
 * Between two tries: the child that never answered is let go as OUR end (the generation moves first, so its exit is no crash and no crash
 * loop), its group is ended and proved gone, and the thread stays `starting`. A result when the start is no longer ours to go on with.
 */
async function endTry(h: TryHost, rec: Rec): Promise<NotifyResult | null> {
  sayStartFailed(h.p, rec, 'the session did not finish starting in time')
  const gen = rec.gen
  const gone = await reapChild(rec, h.p, h.bounds)
  const lost =
    (h.draining() && rec.gen === gen ? null : h.stale(rec, gen)) ?? (rec.state === 'starting' ? null : 'delivered')
  if (lost) return lost
  if (!gone) {
    // as the hung start was before the chain: a start that did not come up, retried (each try ends the old group first)
    h.fail(rec, 'start_failed', 'the session ended, but some of its processes did not', 'init_timeout')
    return 'failed'
  }
  forgetChild(rec)
  if (!h.draining()) return null
  h.fail(rec, 'start_failed', 'the session did not finish starting in time', 'init_timeout') // a planned stop: no new child
  return 'failed'
}

/** `mode` `c` omits the stalled servers. `stalled` names them, for the first try only. */
export async function launchTry(
  h: TryHost,
  rec: Rec,
  thread: WorkerThread,
  s: { sessionId: string; resume: boolean; env: Record<string, string> },
  mode: StallMode,
): Promise<Launch> {
  const p = h.p
  const planFor = (omit?: string[]) =>
    p.plan({
      thread,
      sessionId: s.sessionId,
      resume: s.resume,
      nonce: p.nonce(rec.id),
      baseEnv: s.env,
      sdk: true,
      ...(omit ? { mcpOmit: omit } : {}),
    })
  // servers that hung a start of this thread less than an hour ago are left out at once, while their settings are the same
  let without = mode === 'c' ? rec.mcpSkip : null
  let plan = planFor(without?.names)
  if (mode === 'a' && s.resume && rec.mcpSkip?.names.length && !('refused' in plan)) {
    const file = plan.launch.argv.find((a) => a.startsWith('--mcp-config='))?.slice('--mcp-config='.length)
    if (skipStands(rec.mcpSkip, mcpPlan(file, p.options?.readFile).key, p.clock.now())) {
      without = rec.mcpSkip
      const lock = plan.lockNote // given once per run
      plan = planFor(without.names)
      if (lock && !('refused' in plan)) plan = { ...plan, lockNote: plan.lockNote ?? lock }
      p.audit('sdk_mcp_skipped', { thread: rec.id })
      tellSkipped(rec, p)
    } else rec.mcpSkip = null
  }
  if ('refused' in plan) {
    const { code, detail, hookAbsent } = plan.refused
    h.fail(rec, code, detail, hookAbsent ? 'hook_missing' : undefined)
    return { result: 'failed' }
  }
  // the planner gives some lock lines once per run, so the line is said now: this try may still end before a session is up
  const { lockNote, ...told } = plan
  if (lockNote) tellLaunch(rec, p, { lockNote })
  let options: ReturnType<typeof checkedSessionOptions>
  const gen = ++rec.gen
  try {
    options = checkedSessionOptions(plan, thread, rec, p)
    const prompt = options.systemPrompt
    if (without && prompt && typeof prompt === 'object' && 'preset' in prompt) {
      const append = [prompt.append, mcpMissingNote(without.names)].filter(Boolean).join('\n\n')
      // never recorded: a resumed session would otherwise keep the prompt it was first given
      options = { ...options, systemPrompt: { ...prompt, append, snapshot: false } }
    }
    // the child is spawned detached by this hook, and its pid is stored before it can say hello (spawn.ts)
    delete rec.reportedMode
    rec.mode = options.permissionMode
    options = {
      ...withHelperRules(
        withReplyHold(
          withCronWatch(options, rec, () => rec.gen === gen),
          rec.asks,
          () => rec.gen === gen,
        ),
        plan.rules,
      ),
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
  // a company rule that turns off Talos's protection or keeps its server out: nothing starts, and the thread says which rule
  const server = talosServerOf(options, p.options?.readFile)
  const { HOME, CLAUDE_CONFIG_DIR } = options.env ?? {}
  const rules = { env: { HOME, CLAUDE_CONFIG_DIR }, cwd: plan.cwd, how: { via: 'flag' as const, server } }
  const check = p.companyRule ?? companyRule
  const rule = await check({ ...rules, env: options.env ?? {} })
  if (rec.gen !== gen || rec.state !== 'starting' || h.detached()) return { result: 'unavailable' }
  if (rule !== null) {
    p.audit('sdk_company_rule_refused', { thread: rec.id })
    if (!rec.warm) h.say(rec.id, rule) // a warm start says nothing: the next message's start does
    h.fail(rec, 'start_failed', rule)
    return { result: 'failed' }
  }
  const boundary = applySavedResumeBoundary(options, plan.cwd, p, rec.id)
  if (boundary) {
    await boundary
    if (rec.gen !== gen || rec.state !== 'starting' || h.detached()) return { result: 'unavailable' }
  }
  rec.remote?.prepare(options)
  const input = claudeInput(p.homePaths.home, options, () => rec.q, rec.id, server?.env?.TALOS_AGENT_DIR)
  rec.input = input
  rec.steer = noSteer()
  rec.last = new MainLastReply(() => p.audit('sdk_ended_at_last_reply', { thread: rec.id }))
  rec.last.watch(options, p.endsAtLastReply?.() === true, () => {
    if (rec.gen !== gen || rec.state !== 'running' || rec.ending || rec.hasCrons || rec.asks.ownPending() > 0)
      return false
    // a message that is owed, being asked for, on its way in or still in the inbox; undefined and null: it cannot be told
    if (rec.owed || rec.asking || rec.steer.pending !== null || p.messageWaits?.(rec.id) !== false) return false
    const given = typeof options.settings === 'string' ? options.settings : undefined
    return !stopHookHasWork({ agentDir: plan.cwd, env: options.env ?? {}, given, tasks: holdsBackground(rec) })
  })
  rec.exitedTold = false
  const {
    names,
    key: planKey,
    remote = [],
  } = mode === 'a' && options.resume !== undefined && blocksOnMcpConnect(options.env)
    ? mcpPlan(options.extraArgs?.['mcp-config'], p.options?.readFile)
    : { names: [], key: '', remote: [] as string[] }
  const key = without?.key ?? planKey
  const observe = names.length > 0 // init answers after about 5 s, a dead server gives up after 30 s: only its own state tells
  if (observe) options = { ...options, env: { ...options.env, MCP_CONNECTION_NONBLOCKING: '1' } }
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
  rec.permission = {
    lead: !!thread.fleetLead,
    bypass: options.allowDangerouslySkipPermissions === true,
    check: (mode) => check({ ...rules, mode }),
    started: options.permissionMode,
  }
  rec.q = q
  launchOffOf(q, p.homePaths.home) // what this session starts denied, pinned now (mcp-off-list.ts)
  h.pump(rec, q, gen)
  tellLaunch(rec, p, told) // what this session started without: every plan carries these, so only a session that runs says them
  // the account is read BEFORE the first pointer (or a replayed turn): only the owner's own paid login goes on
  try {
    const deadline = p.clock.now() + h.bounds.initMs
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
    if (observe) {
      const current = () => h.mine(rec) && rec.gen === gen && rec.state === 'starting'
      const stalled = await waitForServers(q, p.clock, deadline, names, current)
      if (!current()) return { result: 'unavailable' }
      if (stalled.length) return { stalled: [...(without?.names ?? []), ...stalled], key }
    }
    // The CLI itself gave up on a hanging server (about 30 s), so init answered and nothing above saw it: the session is up and
    // stays up, and the next starts leave the server out for an hour (the same skip) while the owner is told once.
    if (mode === 'a' && names.length) {
      const here = () => h.mine(rec) && rec.gen === gen && rec.state === 'starting'
      const slow = await slowServers(q, p.clock, deadline - h.bounds.initMs, names, here)
      if (here()) {
        rec.mcpSkip = afterSlowStart(rec.mcpSkip, slow, remote, key, p.clock.now())
        if (rec.mcpSkip?.names.length)
          p.audit('sdk_mcp_slow', { thread: rec.id, servers: String(rec.mcpSkip.names.length) })
        tellSkipped(rec, p)
      }
    }
  } catch (e) {
    const timedOut = e instanceof TimedOut
    if (timedOut && mode === 'c' && h.mine(rec) && rec.gen === gen && rec.state === 'starting')
      return { stalled: [...(without?.names ?? []), ...names], key }
    if (rec.gen === gen && (rec.state === 'starting' || rec.state === 'running'))
      await h.failStart(
        rec,
        timedOut ? 'the session did not finish starting in time' : (e as Error).message,
        timedOut ? 'init_timeout' : 'init_error',
      )
    return { result: 'failed' }
  }
  rec.remote?.started(q)
  return { up: gen, mode }
}
