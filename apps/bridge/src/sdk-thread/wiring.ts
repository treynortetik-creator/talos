// The SDK runner as the supervise command builds it, beside the pane lifecycle: the same pieces (the launch plan, the login
// environment, the thread list, the governor, the notices), the runner's own file, and a tick that takes the hub's wakes for the
// threads whose runtime is `sdk` (the pane engine's reader takes only a message for a pane that is still up). Nothing starts for a thread
// that is not `sdk`: the runner is built always, and `runtime()` is read from config.json through the same thread list.

import { join } from 'node:path'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import {
  REWIND_WAKE_MS,
  WAKE_MAX_AGE_MS,
  WAKE_MAX_FUTURE_MS,
  type WakeFileT,
  WORKER_FILES,
  type WorkerPort,
  type WorkerThread,
  wakeAudit,
} from '@talos-app/protocol'
import { loadEnv } from '../config.ts'
import { noteInit } from '../nyx-agents/entry.ts'
import { BACKFILL_EVERY_MS, backfillAllThreads } from '../usage/ledger-backfill.ts'
import { SdkUsageRecorder } from '../usage/sdk-usage-recorder.ts'
import { TokenLedger } from '../usage/token-ledger.ts'
import { createTurnUsageHook } from '../usage/turn-usage.ts'
import { paneTakesMessage, readNonce, takeRest, takeWarm } from '../worker/files.ts'
import { endStoppedTurn } from '../worker/first-reads.ts'
import { goneOn, holdsOpen, messageWaits, replySent } from '../worker/waiting.ts'
import {
  decideControl,
  giveSession,
  newNonce,
  peekHandoff,
  quietWake,
  releaseWorkerFiles,
  SDK_COMMAND_FILES,
  takeHandoff,
  takeWake,
  WakeNotices,
  writeNonce,
} from '../worker-lifecycle/index.ts'
import { type ExpiryLine, watchAuthExpiry } from './auth-expiry.ts'
import { childConfigDir } from './checks.ts'
import { shareCommandsOf } from './command-share.ts'
import { CompactAsked, compactEndWords } from './compact-asked.ts'
import { SdkContextRecorder } from './context-meter.ts'
import { carryOutControl } from './control-notice.ts'
import { workerRuntime } from './default-runtime.ts'
import { firstTurnPort } from './first-turn.ts'
import { ThreadLiveReplies } from './live-reply.ts'
import { createOwnerCardSink, type OwnerCardDeps } from './owner-card.ts'
import { ownerStopTurn } from './owner-stop.ts'
import type { Clock, SdkMessage, SdkQueryFn, SdkThreadPort } from './port.ts'
import { isRemoteOffLine, REMOTE_WORDS } from './remote-control.ts'
import { DRAIN_MS, SdkThreadRunner } from './runner.ts'
import { SLASH_WORDS } from './slash.ts'
import { fileSdkStore } from './store.ts'
import { TraceStore, traceDir } from './trace.ts'
import { mainTraceStore } from './trace-service.ts'

export type SdkWiringPieces = {
  home: string
  /** Every dedicated thread in config.json, `runtime` included (null: config.json cannot be read; the last list is kept). */
  threads: () => WorkerThread[] | null
  /** Who the owner says answers in a thread (default: Claude in every one). */
  agentOf?: SdkThreadPort['agentOf']
  plan: WorkerPort['launch']['plan']
  loginEnv: SdkThreadPort['loginEnv']
  /** The installed claude's file, when the host knows it (default: unknown, the plan's program is used). */
  claudePath?: SdkThreadPort['claudePath']
  sandboxProfilePath?: string
  /** Is the host's seal intact? Required: a host with no seal (Linux) passes `() => true` itself, so a host never gets an open seal by omission. */
  sealOk: SdkThreadPort['sealOk']
  /** A reason to hold one thread's start, or null (default: none). */
  startGate?: SdkThreadPort['startGate']
  sealWhy?: SdkThreadPort['sealWhy']
  sessionSaved: WorkerPort['launch']['sessionSaved']
  newSessionId: () => string
  maxLive: () => number | null
  keepLive?: SdkThreadPort['keepLive']
  /** Slots the pane engine holds now. */
  liveElsewhere: () => number
  /** Does the pane engine still hold this thread? A start waits for it (one owner at a time). */
  paneHolds?: (threadId: string) => boolean
  audit: (event: string, fields?: Record<string, string>) => void
  post: SdkThreadPort['post']
  clock: Clock
  queryFn?: SdkQueryFn
  options?: SdkThreadPort['options']
  proc?: SdkThreadPort['proc']
  bounds?: SdkThreadPort['bounds']
  /** The token ledger, when the host opened it already (default: opened here). */
  ledger?: TokenLedger
  /** A session read `authentication_failed`: the line the owner is to be told, or null (auth-expiry.ts). */
  authExpired?: (thread: string) => ExpiryLine | null
  /** Every session message, for the flag that says Claude needs a sign-in. */
  signInHeard?: (m: SdkMessage) => void
  replyChanged?: (owner: string) => void
  /** The live bridge's hub socket: a tool ask of an SDK thread becomes the owner's card through it (owner-card.ts). None: every ask is denied at once. */
  hubSock?: string
  /** Test seam for the card's socket. */
  ownerCard?: Pick<OwnerCardDeps, 'connect' | 'clock'>
}

/**
 * A tick the supervisor's shared loop never waits for: a cold SDK start can take up to a minute (the child's initialization), and the loop
 * also runs sign-in, the desk, restarts and Main. There is no guard over the whole pass: each thread has its own in-flight guard inside the
 * tick (`serve`), so a hung start holds only that thread and the next pass serves the others. A failed pass goes to `onError`.
 */
export function detachedTick(tick: () => Promise<void>, onError: (e: unknown) => void): () => void {
  return () => void tick().catch(onError)
}

/** How long a slash command has to be typed before the next message, park or restart is taken: under one pass of the timer. */
const TYPING_MS = 900

export function createSdkRunner(p: SdkWiringPieces) {
  // null until one good list has been read: an unreadable config at startup switches nothing out (the pane engine's haveList rule)
  let last: WorkerThread[] | null = null
  const all = (): WorkerThread[] => {
    const now = p.threads()
    if (now) last = now
    return last ?? []
  }
  const haveList = () => last !== null
  const mine = (): WorkerThread[] => all().filter((t) => workerRuntime(t) === 'sdk')
  const trace = new TraceStore({ home: p.home, now: () => p.clock.now(), clock: p.clock, audit: p.audit })
  const expired = p.authExpired
    ? watchAuthExpiry(p.authExpired, (t, text) => void p.post(t, text).catch(() => {}))
    : null
  const usage = new SdkUsageRecorder({ home: p.home, clock: p.clock, audit: p.audit })
  const compactions = new CompactAsked()
  const context = new SdkContextRecorder({ home: p.home, now: () => p.clock.now() })
  const ledger = p.ledger ?? new TokenLedger({ home: p.home, now: () => p.clock.now(), audit: p.audit })
  const ownerCard = p.hubSock
    ? createOwnerCardSink({
        sockPath: p.hubSock,
        nonce: (t) => readNonce(p.home, t) ?? null,
        // the hub goes before this host does: a card it takes along is no answer, and the agent is told none. The turn is cut as it waits
        asks: (t) => (stopping ? null : runner.asksOf(t)),
        remote: (t) => runner.remoteOn(t),
        trace,
        audit: p.audit,
        ...p.ownerCard,
      })
    : undefined
  const live = new ThreadLiveReplies({ home: p.home, audit: p.audit, changed: p.replyChanged })
  const signInTold = new Set<string>() // threads whose turn read an authentication_failed that the sign-in line tells
  const port: SdkThreadPort = {
    clock: p.clock,
    queryFn: p.queryFn ?? (sdkQuery as unknown as SdkQueryFn),
    threads: mine,
    runtime: (id) => workerRuntime(all().find((t) => t.id === id)),
    ...(p.agentOf ? { agentOf: p.agentOf } : {}),
    plan: p.plan,
    loginEnv: p.loginEnv,
    claudePath: p.claudePath ?? (() => null),
    ...(p.sandboxProfilePath ? { sandboxProfilePath: p.sandboxProfilePath } : {}),
    homePaths: { home: p.home, threadsDir: traceDir(p.home), workersFile: join(p.home, 'sdk-workers.json') },
    sealOk: p.sealOk,
    ...(p.startGate ? { startGate: p.startGate } : {}),
    ...(p.sealWhy ? { sealWhy: p.sealWhy } : {}),
    post: p.post,
    notice: (id, action, text) => notices.say(id, action, text, false), // a restart a session control asked for is never a quiet one
    sessionSaved: p.sessionSaved,
    newSessionId: p.newSessionId,
    nonce: (id) => {
      const n = newNonce()
      writeNonce(p.home, id, n)
      return n
    },
    release: (id) => {
      usage.release(id)
      live.end(id)
      releaseWorkerFiles(p.home, id)
    },
    maxLive: p.maxLive,
    ...(p.keepLive ? { keepLive: p.keepLive } : {}),
    liveElsewhere: p.liveElsewhere,
    ...(p.paneHolds ? { paneHolds: p.paneHolds } : {}),
    messageWaits: (id, since) => messageWaits(p.home, id, p.clock.now(), since),
    endStoppedTurn: (id, since, pointer) => {
      compactions.stopped(id)
      endStoppedTurn(p.home, id, since, p.clock.now(), pointer)
    },
    goneOn: (id, at) => goneOn(p.home, id, at),
    replySent: (id, reply) => replySent(p.home, id, reply),
    holdsOpen: (id) => p.threads() === null || holdsOpen(p.home, id), // null: config.json cannot be read now
    handoff: {
      peek: (id) => peekHandoff(p.home, id),
      take: (id) => takeHandoff(p.home, id),
      give: (id, sessionId, owed, folder) => giveSession(p.home, id, sessionId, owed, folder),
    },
    store: fileSdkStore(p.home),
    trace: {
      append: (t, m) => trace.append(t, m),
      error: (t, x) => trace.error(t, x),
      begin: (t) => {
        signInTold.delete(t)
        trace.clearLive(t)
      },
    },
    audit: p.audit,
    signInTold: (t) => signInTold.delete(t),
    usage: (t, s, m, q, next) => {
      live.onMessage(t, m, next) // first: what follows must not delay the words
      p.signInHeard?.(m)
      if (expired?.(t, m)) signInTold.add(t) // only a line that was told, a sub-agent's too
      noteInit(p.home, t, m) // what a start shows of Nyx, for an agent the owner added it to
      usage.onMessage(t, s, m, q)
      shareCommandsOf(p.home, p.clock, t, m, q, s) // the thread's own `/` list, for the app's picker (command-share.ts)
      context.onMessage(t, s, m) // the thread's context meter (context-meter.ts)
      const size = context.syncWindow(t, s, m, q) // its window is the session's own, as /context says it (#1533)
      const end = compactions.hear(t, q, m) // the end of a compaction the owner asked for (compact-asked.ts): said quietly
      if (end)
        void size
          .then((pc) => p.post?.(t, compactEndWords(end, pc ?? context.percentOf(t, end.postTokens)), true))
          .catch(() => undefined)
    },
    compactAsked: (t, q) => compactions.ask(t, q),
    turnUsage: createTurnUsageHook({
      ledger,
      now: () => p.clock.now(),
      audit: p.audit,
    }),
    ...(ownerCard
      ? {
          toolAsks: {
            ...ownerCard,
            ask: (a) => {
              live.asked(a.thread, a.toolUseID)
              ownerCard.ask(a)
            },
          },
        }
      : {}),
    ...(p.hubSock
      ? {
          first: firstTurnPort({
            home: p.home,
            sockPath: p.hubSock,
            clock: p.clock,
            nonce: (t) => readNonce(p.home, t) ?? null,
            loginEnv: p.loginEnv,
          }),
        }
      : {}),
    endsAtLastReply: () => loadEnv({ ...process.env, TALOS_APP_HOME: p.home }).fewerRequests?.threads === true,
    ...(p.options ? { options: p.options } : {}),
    ...(p.proc ? { proc: p.proc } : {}),
    ...(p.bounds ? { bounds: p.bounds } : {}),
  }
  const runner = new SdkThreadRunner(port)
  // one thread at a time is looked after in its own turn: a thread whose stop or start is slow (a wedged child) is skipped by the
  // next tick while the others go on, and its wake stays in the file until it is free
  const inflight = new Set<string>()
  const serve = async (id: string, work: () => Promise<void>): Promise<void> => {
    if (inflight.has(id)) return
    inflight.add(id)
    try {
      await work()
    } finally {
      inflight.delete(id)
    }
  }
  // a slash command the hub wrote for this thread: refused when stale (an old tap never runs later), else run or answered; every
  // answer is posted in the thread, where the phone shows it
  const command = async (id: string, wake: WakeFileT): Promise<void> => {
    const age = p.clock.now() - Date.parse(wake.at)
    const fresh = age <= WAKE_MAX_AGE_MS && age >= -WAKE_MAX_FUTURE_MS
    // the owner's Stop (owner-stop.ts): only from the owner's own control, never a stale one; it answers by its own line in the thread
    const stopTurn = ownerStopTurn(wake.text)
    if (stopTurn !== undefined) {
      if (wake.by !== 'owner') return // not the owner's: dropped
      if (fresh) await runner.interrupt(id, stopTurn)
      else await p.post?.(id, SLASH_WORDS.stale)?.catch(() => undefined)
      return
    }
    if (!fresh) {
      const saved = wake.by === 'owner' && isRemoteOffLine(wake.text ?? '')
      await p.post?.(id, saved ? REMOTE_WORDS.offSaved : SLASH_WORDS.stale)?.catch(() => undefined)
      return
    }
    // the thread left the SDK with the command unread: said now, so it can never run in a later SDK session
    if (port.runtime(id) !== 'sdk') {
      await p.post?.(id, SLASH_WORDS.moved)?.catch(() => undefined)
      return
    }
    // a command can wait for the CLI's answer (up to 12 s): it runs apart from the wake loop, so a Stop for this thread is not held behind it
    void runner
      .slash(id, wake.text ?? '', { owner: wake.by === 'owner', at: Date.parse(wake.at) })
      .then((a) => p.post?.(id, a.text)?.catch(() => undefined))
      .catch(() => p.audit('sdk_slash_failed', { thread: id }))
  }
  const notices = new WakeNotices({
    audit: p.audit,
    wallMs: () => p.clock.now(),
    post: (t, text, quiet) => p.post?.(t, text, quiet),
  })
  let prunedAt = Number.NEGATIVE_INFINITY
  let trimmedAt = Number.NEGATIVE_INFINITY
  let backfilledAt = Number.NEGATIVE_INFINITY
  // the sessions run with the login env, so their transcripts are under that env's config folder (checks.ts resolves it for the child)
  const roots = () => {
    const dir = childConfigDir(p.loginEnv() ?? {})
    return dir ? [join(dir, 'projects')] : []
  }
  const controls = { home: p.home, wallMs: () => p.clock.now(), audit: p.audit }
  /** When a thread's last slash command was taken: it is typed a moment later. */
  const typedAt = new Map<string, number>()
  let owedKicked = false
  /** A stop is under way: a pass still going takes no further wake, so it stays in its file for the next supervisor. */
  let stopping = false
  return {
    runner,
    ledger,
    /** A planned stop of the supervisor: the turns that run are let end (a bound), then every child is let go. */
    async stop(ms: number = DRAIN_MS): Promise<void> {
      stopping = true
      await runner.drain(ms)
      runner.detach()
      live.stop()
    },
    /** Reads the hub's wake and control files for the sdk threads, and ends a session whose thread is not `sdk` any more. */
    async tick(): Promise<void> {
      all()
      notices.retry()
      if (!haveList()) return // no good thread list yet: nothing is started, and nothing is switched out on a guess
      if (!stopping) void runner.checkPermission().catch(() => p.audit('sdk_thread_permission_failed'))
      const ids = new Set(mine().map((t) => t.id))
      if (!owedKicked) {
        // the first good list: a message a restored record still owes (read before the list was known) is delivered, once. Not as
        // a new message: nothing new came, so its wait for a slot is not begun again; nor as a Resume, which nobody asked for
        owedKicked = true
        for (const id of runner.owedIds())
          if (ids.has(id)) void serve(id, () => runner.notify(id, 'owed').then(() => undefined))
      }
      // the token ledger reads the sessions' transcripts: at the first good list (a restart keeps the totals) and every ten minutes
      if (p.clock.now() - backfilledAt >= BACKFILL_EVERY_MS) {
        backfilledAt = p.clock.now()
        void backfillAllThreads({ ledger, home: p.home, roots, audit: p.audit })
      }
      // the trace keeps seven days: swept at the start and every six hours
      if (p.clock.now() - prunedAt >= 6 * 3_600_000) {
        prunedAt = p.clock.now()
        trace.pruneAll()
        mainTraceStore({ home: p.home, now: () => p.clock.now(), audit: p.audit }).prune(['main'])
      }
      const work: Promise<void>[] = [...ids].map((id) =>
        serve(id, async () => {
          await runner.switchOut(id) // for an sdk thread this only takes away a stamp left from its time of leaving
          await runner.checkLaunch(id)
          await runner.acceptHandoff(id) // a message the pane engine left owed is delivered without a wake
          // Recovery or a slow command can outlast a runtime switch. Leave the next wake for its current owner.
          // An entry that reads again is restored first, which can take seconds: a wake is taken only with nothing left to wait for.
          for (await runner.adopt(id); !stopping && port.runtime(id) === 'sdk'; await runner.adopt(id)) {
            // a file change or the timer can call this right behind a slash command: until that is typed, only a Stop or another command
            const typing = p.clock.now() - (typedAt.get(id) ?? Number.NEGATIVE_INFINITY) < TYPING_MS
            const files = typing
              ? SDK_COMMAND_FILES
              : paneTakesMessage(p.home, id, p.clock.now())
                ? [...SDK_COMMAND_FILES, WORKER_FILES.control]
                : undefined
            const wake = takeWake(p.home, id, files)
            if (!wake) break
            if (wake.action === 'rewind') {
              const deadline = Date.parse(wake.at) + REWIND_WAKE_MS
              if (wake.control_id && p.clock.now() < deadline)
                await runner.rewind(id, { controlId: wake.control_id, messageId: wake.message_ids[0]!, deadline })
              continue
            }
            if (wake.action !== 'pointer' && wake.action !== 'command') {
              const state = runner.stateOf(id)
              const decision = decideControl(
                controls,
                wake,
                state !== 'running' && state !== 'starting' && state !== 'stopping',
              )
              if (!decision) continue
              if (!decision.take) {
                p.audit(decision.audit, { ...wakeAudit(wake, decision.why) })
                if (decision.notice) notices.say(id, wake.action, decision.notice, quietWake(wake))
                continue
              }
            }
            if (wake.action === 'pointer') await runner.notify(id)
            else if (wake.action === 'command') {
              const stop = ownerStopTurn(wake.text) !== undefined
              if (!stop) typedAt.set(id, p.clock.now())
              await command(id, wake)
              // a slash command is typed in a moment, not yet: a park, restart or message read now would end or fill the session under it
              if (!stop) break
            } else await carryOutControl(runner, notices, p.audit, { ...wake, action: wake.action })
          }
          runner.keepUp(id)
          // before an update on a Mac short of memory; a slash command on its way in goes first
          if (takeRest(p.home, id, p.clock.now()) && p.clock.now() - (typedAt.get(id) ?? 0) >= TYPING_MS)
            await runner.rest(id)
          // after the wakes, and not awaited: a message that comes while a warm start is under way is taken by the next pass
          if (takeWarm(p.home, id, p.clock.now()))
            void runner.warm(id).catch(() => p.audit('sdk_warm_error', { thread: id }))
        }),
      )
      // flipped back to cli (or no longer dedicated): handed over to the pane engine, at idle, in order (runner.switchOut)
      // what the owner left for the SDK session is answered first: a Stop still ends the turn that runs, a slash command is told it did not run.
      // The pane's reader never takes those files.
      const left = new Set([...all().map((t) => t.id), ...runner.recIds()].filter((id) => !ids.has(id)))
      for (const id of left)
        work.push(
          serve(id, async () => {
            for (let w = takeWake(p.home, id, SDK_COMMAND_FILES); w; w = takeWake(p.home, id, SDK_COMMAND_FILES))
              await command(id, w)
            await runner.switchOut(id)
          }),
        )
      await Promise.all(work)
      const now = p.clock.now()
      if (!stopping && now - trimmedAt >= 30_000) {
        trimmedAt = now
        await runner.trimIdle((id) => !inflight.has(id) && now - (typedAt.get(id) ?? -Infinity) >= TYPING_MS)
      }
    },
  }
}
