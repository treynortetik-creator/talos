// The SDK runner as the supervise command starts it: built from the same pieces as the pane lifecycle (its launch plan, login environment
// and thread list, so an SDK session is launched from exactly the plan a pane would get), then restored from its own file.
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import type { SdkHostPort, WorkerPort, WorkerThread } from '@talos-app/protocol'
import type { ExpiryLine } from '../sdk-thread/auth-expiry.ts'
import { keepLiveFor } from '../sdk-thread/cap-room.ts'
import { sdkDesktopPath } from '../sdk-thread/default-runtime.ts'
import type { MacGate } from '../sdk-thread/host-gate.ts'
import type { Clock, SdkMessage, SdkQueryFn } from '../sdk-thread/port.ts'
import { createSdkRunner, detachedTick } from '../sdk-thread/wiring.ts'
import { whoAnswers } from '../thread-agents.ts'
import { TokenLedger } from '../usage/token-ledger.ts'
import type { WorkerLifecycle } from '../worker-lifecycle/index.ts'

export type SdkRunnerPieces = {
  home: string
  port: () => WorkerPort
  configReaders: { threads: () => WorkerThread[] | null; maxLive?: () => number | null }
  audit: (event: string, fields?: Record<string, string>) => void
  /** The link the pane lifecycle's port reads the runner through (bound here once the runner exists). */
  link: SdkLink
  /** The pane lifecycle (null until it exists): whether it holds a thread, and how many panes hold a slot, counted live (the same count it makes of the SDK's). */
  lifecycle: () => Pick<WorkerLifecycle, 'holds' | 'liveCount'> | null
  /** A host with its own facts and gate (the Mac, sdk-mac-host.ts). None: this supervisor's own. */
  host?: { facts: SdkHostPort; gate: MacGate; realFile: (program: string) => string }
  /** An SDK session read `authentication_failed`: the line the owner is to be told, or null (sdk-thread/auth-expiry.ts). */
  authExpired?: (thread: string) => ExpiryLine | null
  signInHeard?: (m: SdkMessage) => void
  /** Test seams: the SDK's query and the clock (default: the real ones). */
  queryFn?: SdkQueryFn
  clock?: Clock
}

/** What the pane lifecycle asks of the runner (WorkerPort.sdk), bound once the runner is built: until then it holds nothing. */
export type SdkLink = NonNullable<WorkerPort['sdk']> & {
  bind(r: {
    owns(id: string): boolean
    liveCount(): number
    restart(id: string, fresh: boolean): Promise<unknown>
    stateOf(id: string): string
  }): void
  /** The runner's own restart of an SDK thread's session (the pane lifecycle refuses it). False: the runner does not hold this thread. */
  restart(id: string): Promise<boolean>
  /** The runner's state for a thread it holds (`off`, `running`, ...), or null when it does not hold it. */
  state(id: string): string | null
  /** The threads' token ledger once `openLedger` ran (none: the runner opens its own). */
  ledger?: TokenLedger
}

/**
 * A thread's restart once Claude is signed in again. An SDK thread is the runner's (the pane lifecycle refuses it), any other goes
 * through `pane`. An SDK thread the owner stopped (`off`) stays off. One in a turn (`starting`, `running`) is not cut: the answer is
 * 'busy' and the caller asks again once it is idle.
 */
export async function restartAfterSignIn(
  link: SdkLink,
  pane: { submit(key: string, id: string, req: { kind: 'restart' }): Promise<unknown> } | null,
  id: string,
): Promise<void | 'busy'> {
  const state = link.state(id)
  if (state === null) return void (await pane?.submit(`restart-${randomUUID()}`, id, { kind: 'restart' }))
  if (state === 'starting' || state === 'running') return 'busy'
  if (state === 'off') return
  await link.restart(id)
}

/**
 * Is this thread closed to a sign-in: archived, deleted or no longer a session of its own (not in the list), or an SDK thread the owner
 * stopped? A list that cannot be read (null) says nothing.
 */
export function closedForSignIn(link: SdkLink, threads: { id: string }[] | null, id: string): boolean {
  return (threads !== null && !threads.some((t) => t.id === id)) || link.state(id) === 'off'
}

/**
 * Opens the threads' token ledger for the runner. Resolves when its one large file of before is parsed, which is done in one go and so
 * must not happen while live text runs; the rest is read in steps, and nobody waits for it here.
 */
export async function openLedger(
  link: SdkLink,
  home: string,
  audit: (event: string, fields?: Record<string, string>) => void,
): Promise<void> {
  link.ledger = new TokenLedger({ home, audit })
  await link.ledger.oldFileRead
}

export function makeSdkLink(): SdkLink {
  let runner: Parameters<SdkLink['bind']>[0] | null = null
  return {
    owns: (id) => runner?.owns(id) ?? false,
    state: (id) => (runner?.owns(id) ? runner.stateOf(id) : null),
    restart: async (id) => {
      if (!runner?.owns(id)) return false
      await runner.restart(id, false)
      return true
    },
    live: () => runner?.liveCount() ?? 0,
    bind: (r) => {
      runner = r
    },
  }
}

const statKey = (p: string): string => {
  try {
    const s = statSync(p)
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return ''
  }
}

/**
 * A thread list read again only when config.json's stamp changed, or after `maxAgeMs` (the plugin files beside it change too): the
 * runner's tick runs every second and the pane lifecycle reads the list on every pass already. An unreadable answer (null) is never kept.
 */
export function cachedThreads<T>(
  read: () => T | null,
  stamp: () => string,
  now: () => number,
  maxAgeMs = 30_000,
): () => T | null {
  let kept: { value: T; stamp: string; at: number } | null = null
  return () => {
    const k = stamp()
    if (kept && kept.stamp === k && now() - kept.at < maxAgeMs) return kept.value
    const value = read()
    kept = value === null ? null : { value, stamp: k, at: now() }
    return value
  }
}

/** The wall clock, as the pane lifecycle and the SDK runner both take it. */
export const realClock = {
  now: () => Date.now(),
  setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as never),
}

export function startSdkRunner(d: SdkRunnerPieces) {
  const desktop = sdkDesktopPath(d.home)
  const h = d.host
  const plan: WorkerPort['launch']['plan'] = (o) => d.port().launch.plan(o)
  const sdk = createSdkRunner({
    home: d.home,
    threads: cachedThreads(
      () => d.configReaders.threads(),
      () => `${statKey(join(d.home, 'config.json'))}|${desktop ? statKey(desktop) : ''}`,
      () => Date.now(),
    ),
    // the name saved with the thread, only while the owner is signed in to it, else what the Mac app's own settings file says for the thread
    agentOf: (id, saved) => whoAnswers(d.home, desktop, id, saved),
    plan: h ? h.facts.plan : plan,
    loginEnv: h ? h.facts.loginEnv : () => d.port().launch.loginEnv.current(),
    // Linux has no host seal to vouch for (the Mac app's seal is Swift's and crosses as a flag file, sdk-mac-host.ts)
    sealOk: h ? h.facts.sealOk : () => true,
    ...(h
      ? {
          claudePath: h.facts.claudePath,
          startGate: h.gate.startGate,
          sealWhy: h.gate.sealWhy,
          keepLive: () => keepLiveFor(totalmem()),
          options: { realFile: h.realFile },
          queryFn: h.gate.query(d.queryFn ?? (sdkQuery as unknown as SdkQueryFn)),
        }
      : d.queryFn
        ? { queryFn: d.queryFn }
        : {}),
    sessionSaved: (cwd, id, env) => d.port().launch.sessionSaved(cwd, id, env),
    newSessionId: () => randomUUID(),
    maxLive: () => d.configReaders.maxLive?.() ?? null,
    liveElsewhere: () => d.lifecycle()?.liveCount() ?? 0,
    paneHolds: (id) => d.lifecycle()?.holds(id) ?? false,
    audit: d.audit,
    post: h
      ? h.facts.post
      : (thread, text, quiet) => d.port().post?.(thread, text, quiet) ?? Promise.resolve('unknown'),
    clock: d.clock ?? realClock,
    // an ask of a tool the SDK cannot decide alone is the owner's card, raised through the live bridge's hub socket
    hubSock: join(d.home, 'run', 'hub.sock'),
    ...(d.authExpired ? { authExpired: d.authExpired } : {}),
    ...(d.signInHeard ? { signInHeard: d.signInHeard } : {}),
    ...(d.link.ledger ? { ledger: d.link.ledger } : {}),
  })
  d.link.bind(sdk.runner)
  void sdk.runner.restore().catch((e) => d.audit('sdk_restore_failed', { error: (e as Error).message, runtime: 'sdk' }))
  // the supervisor's loop starts a pass and goes on (a slow cold start never holds sign-in, the desk, restarts or Main)
  const tick = detachedTick(sdk.tick, (e) =>
    d.audit('sdk_tick_failed', { error: String((e as Error)?.message ?? e), runtime: 'sdk' }),
  )
  return { ...sdk, tick }
}
