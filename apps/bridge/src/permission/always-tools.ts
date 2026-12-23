// "Always allow" on a Claude Code tool rule (packages/protocol/src/always-allow-tools.ts). The bridge only STORES here, and only from the
// owner's signed tap on a permission card a PermissionRequest hook raised with Claude Code's own offer ("Allow for this session"): the
// tap's `always_hash` must match the rules THIS bridge holds and the scope THIS bridge proved (relay.ts `onResolved`). Never from the
// agent, a share, a hand-off or any text. The rules take effect through Claude Code's own engine: the supervisor and the Main launch write
// them into `permissions.allow` of the settings file of the session of that scope (always-rules.ts), at that session's next start. The
// bridge never answers a call on a stored rule, so nothing here can let a call through.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  type AgentConfigT,
  ALWAYS_TOOLS_MAX,
  type AlwaysToolEntryT,
  alwaysToolListWords,
  alwaysToolScopeWords,
  MAIN_SCOPE,
  redact,
  type SessionRuleT,
  settingsPath,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { configSyncFrame } from '../frames-out.ts'
import { grantToolRules } from '../tripwire.ts'

const STOP = `To stop: ${settingsPath('alwaysAllowed')} (a running session keeps it until it ends).`

/** The parent of a pid, or undefined when `ps` cannot say. */
export function ppidViaPs(pid: number): number | undefined {
  if (process.platform === 'linux') {
    // /proc/<pid>/stat: "pid (comm) state ppid ..."; comm may hold spaces and parens, so cut at the last ')'.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const n = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
      if (Number.isInteger(n)) return n
    } catch {
      return undefined
    }
  }
  try {
    const r = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 })
    const n = Number((r.stdout ?? '').trim())
    return r.status === 0 && Number.isInteger(n) ? n : undefined
  } catch {
    return undefined
  }
}

/** The socket peer may be the session process itself, or a hook launched through a shell wrapper. */
export function peerInProcessTree(
  peerPid: number | undefined,
  root: number,
  ppidOf: (pid: number) => number | undefined = ppidViaPs,
): boolean {
  let pid: number | undefined = peerPid
  for (let hops = 0; hops < 8 && pid !== undefined && pid > 1; hops++) {
    if (pid === root) return true
    pid = ppidOf(pid)
  }
  return false
}

/**
 * Is this request the main session's own, PROVEN? The pid a hook reports about itself proves nothing, so the kernel's word is used: the
 * hub reads the pid at the other end of the socket (hub/peer-pid.ts), and that process must sit below the Claude Code this bridge is the
 * channel of (the bridge's parent, the first of `sessionPids`), and the pid the hook named must be one of the session's pids. What this
 * proves: the caller runs under Main's own Claude Code, so a worker session (which does not) cannot ask for Main's scope. What it does
 * not prove: that the caller is the hook and not another process Main's agent started; a card it raises still shows the owner every
 * rule in plain words, and he decides. No peer pid (an unreadable socket, another platform) means not proven.
 */
export function peerIsMainSession(
  peerPid: number | undefined,
  claimedPid: number | undefined,
  sessionPids: readonly number[],
  ppidOf: (pid: number) => number | undefined = ppidViaPs,
): boolean {
  const claude = sessionPids[0]
  if (peerPid === undefined || claimedPid === undefined || claude === undefined || claude <= 1) return false
  if (!sessionPids.includes(claimedPid)) return false
  return peerInProcessTree(peerPid, claude, ppidOf)
}

/**
 * The scope a hook's rules would be kept in: the thread its connection PROVED (hub/server.ts `proveAsker`), or `main` for a request
 * `peerIsMainSession` proved. A main-session hook's folder or reported pid is never used. A thread that is itself called `main` has no
 * scope (it would be the main session's), so it is asked every time.
 */
export function toolScope(req: { thread?: string }, mainProven: boolean): string | undefined {
  if (req.thread !== undefined) return req.thread === MAIN_SCOPE ? undefined : req.thread
  return mainProven ? MAIN_SCOPE : undefined
}

/** The list as it is now: read from the file at this moment, never a copy. */
function listNow(ctx: Pick<BridgeContext, 'config'>): readonly AlwaysToolEntryT[] {
  ctx.config.refresh()
  return ctx.config.config.always_allow_tools ?? []
}

/** Would a tap now have room to store these rules in this scope? (A card offers the button only when it would.) */
export function roomFor(ctx: Pick<BridgeContext, 'config'>, rules: readonly SessionRuleT[], scope: string): boolean {
  const list = listNow(ctx)
  const fresh = rules.filter(
    (r) => !list.some((e) => e.tool === r.tool && e.content === r.content && e.scope === scope),
  )
  return list.length + fresh.length <= ALWAYS_TOOLS_MAX
}

/**
 * The rules in words for a line in the thread: a command is stored and said there, so a credential in it (a -u user:pass, an ?api_key=)
 * goes first, rule by rule (redact reads a command, not the words around it).
 */
const saidWords = (ctx: Pick<BridgeContext, 'env'>, rules: readonly SessionRuleT[]): string =>
  alwaysToolListWords(
    rules.map((r) => ({ ...r, content: redact(r.content, { userHome: ctx.env.userHome, appHome: ctx.env.home }) })),
  )

/** How the thread says the scope: the main agent, or the thread's name. */
function scopeName(config: AgentConfigT, scope: string): string {
  return alwaysToolScopeWords(scope, config.threads.find((t) => t.id === scope)?.name)
}

/**
 * Stores the rules the owner's signed tap chose, in the scope this bridge proved, and says so in the thread. The caller has already
 * checked the signature, the ledger and both hashes. Resolves to what happened: `stored`, `present` (all already there) or `full`
 * (the list is at its cap: nothing stored, the owner is told). Never throws.
 */
export async function storeFromOwnerTap(
  ctx: BridgeContext,
  rules: readonly SessionRuleT[],
  scope: string,
  threadId: string,
): Promise<'stored' | 'present' | 'full'> {
  const now = ctx.clock.now()
  const res: { outcome: 'stored' | 'present' | 'full' } = { outcome: 'present' }
  let after: AgentConfigT | undefined
  try {
    after = ctx.config.update((c) => {
      const list = [...(c.always_allow_tools ?? [])]
      const fresh = rules.filter(
        (r) => !list.some((e) => e.tool === r.tool && e.content === r.content && e.scope === scope),
      )
      if (fresh.length === 0) return c
      if (list.length + fresh.length > ALWAYS_TOOLS_MAX) {
        res.outcome = 'full'
        return c
      }
      res.outcome = 'stored'
      const added_at = new Date(now).toISOString()
      return {
        ...c,
        always_allow_tools: [...list, ...fresh.map((r) => ({ tool: r.tool, content: r.content, scope, added_at }))],
      }
    })
  } catch (e) {
    ctx.log.warn('always allow (tool) not recorded', { error: (e as Error).message })
    await postSystemNotice(ctx, 'Always allow could not be saved, so this was allowed for this session only.', {
      thread: threadRef(ctx, threadId),
    }).catch(() => {})
    return 'full'
  }
  const thread = threadRef(ctx, threadId)
  if (res.outcome === 'full') {
    await postSystemNotice(
      ctx,
      `Always allow is full (${ALWAYS_TOOLS_MAX} rules), so this was allowed for this session only. Remove some in ${settingsPath('alwaysAllowed')}.`,
      { thread },
    ).catch(() => {})
    return 'full'
  }
  // the owner's own tap on exactly these rules is the one thing that grants them (tripwire.ts granted_tools): also when they were already
  // in the list (an entry put there by anything else stays ungranted until he taps it himself)
  try {
    grantToolRules(
      ctx.env.home,
      rules.map((r) => ({ tool: r.tool, content: r.content, scope })),
    )
  } catch (e) {
    // not granted, so it will not apply from the next start: say so rather than "Always allowed"
    ctx.log.warn('always allow (tool) grant not recorded', { error: (e as Error).message })
    await postSystemNotice(ctx, 'Always allow could not be saved, so this was allowed for this session only.', {
      thread: threadRef(ctx, threadId),
    }).catch(() => {})
    return 'full'
  }
  if (res.outcome === 'present') return 'present'
  ctx.log.info('tool rules always allowed by the owner', { count: rules.length, scope })
  await ctx.transport
    .sendDurable(configSyncFrame(now, after as AgentConfigT))
    .then(() => ctx.config.markSynced(after as AgentConfigT))
    .catch((e) => ctx.log.warn('config.sync not sent', { error: (e as Error).message }))
  await postSystemNotice(
    ctx,
    `Always allowed in ${scopeName(after as AgentConfigT, scope)}: ${saidWords(ctx, rules)}. This session has it now; that session starts with it from its next start on. ${STOP}`,
    { thread, settingsChanged: true },
  ).catch(() => {})
  return 'stored'
}
