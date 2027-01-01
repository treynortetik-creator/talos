// The services every part of the bridge shares. Built once in bridge.ts; tests build it with fakes.
import { type Frame, type MessageT, newId, newUlid } from '@talos-app/protocol'
import type { AppService } from './apps/service.ts'
import type { CardExpiry } from './card-expiry.ts'
import type { CardLedger } from './cards-ledger.ts'
import type { Clock } from './clock.ts'
import type { BridgeEnv, BridgePaths } from './config.ts'
import type { ConfigFile } from './config-file.ts'
import type { ConfigProposals } from './config-propose/service.ts'
import type { DeviceStore } from './devices.ts'
import type { DialogCards } from './dialog-card.ts'
import { receiptFrame, replyFrame } from './frames-out.ts'
import type { WatchQueue } from './fs-watch.ts'
import type { HistoryStore } from './history-store.ts'
import { withoutPages } from './local-lines.ts'
import type { Logger } from './log.ts'
import { holdOwnerNotice, newResendMemory, resendToMain } from './main-resend.ts'
import { pidAlive } from './main-wake.ts'
import type { MediaStore } from './media.ts'
import type { ModLink } from './mod/link.ts'
import { type Notification, systemNotification, type ThreadRef } from './notify.ts'
import { say } from './owner-words.ts'
import type { PermissionRelay } from './permission/relay.ts'
import type { RelayHttp } from './relay-http.ts'
import { ReplyDebt } from './reply-debt.ts'
import type { ScheduleService } from './schedules/service.ts'
import type { SessionControls } from './session/controls.ts'
import type { Transport } from './transport.ts'
import type {
  BugContextSeam,
  FilesServiceSeam,
  FolderServiceSeam,
  HealthService,
  MemoryService,
  SearchService,
  SpeakServiceSeam,
  ThreadTraceService,
} from './v2-seams.ts'

/** kv key holding the ids the agent was told about and has not touched (D39). */
const UNANSWERED_KEY = 'unanswered_v1'
/** A pending id older than this is not reported: the owner has long since moved on or asked again. */
export const UNANSWERED_MAX_AGE_MS = 14 * 24 * 3600_000
const UNANSWERED_MAX_ENTRIES = 500

type Pending = { thread: string; at: number; run: string; pid: number }

/**
 * Owner messages the agent was told about and has not touched yet; a tool call with that thread marks them `seen`.
 *
 * With `persist` (the live main bridge) the pending ids are also kept in the store, stamped with this process' run id, so
 * a session that dies with a message in flight is noticed by the next one (D39: the app showed Delivered forever and the
 * relay and `hasSeen` both treat the message as handled). The in-memory list is what `unread` and `take` read; the store
 * copy is only read by `takeUnansweredFromEarlierRuns`.
 */
export class SeenTracker {
  private pending = new Map<string, string[]>()
  /** The record of owner messages read and not yet answered (reply-debt.ts): a post settles it through `answered`, the same seam as the older records. */
  debt?: Pick<
    ReplyDebt,
    | 'snapshot'
    | 'settle'
    | 'arm'
    | 'owed'
    | 'live'
    | 'owedAll'
    | 'due'
    | 'get'
    | 'set'
    | 'abandon'
    | 'takeStill'
    | 'hold'
    | 'askStill'
  >
  /** Per process. A reconnect keeps it; a restart does not, which is how an earlier session's entries are told apart. */
  readonly run = newUlid()
  constructor(private persist?: { store: Pick<HistoryStore, 'kvGet' | 'kvSet'>; clock: Clock }) {}
  /** A tracker with the reply-debt record kept in the store's database; `persist` keeps the older unanswered record too. */
  static withDebt(persist: boolean, store: HistoryStore, clock: Clock, log: Pick<Logger, 'warn'>): SeenTracker {
    const s = new SeenTracker(persist ? { store, clock } : undefined)
    s.debt = new ReplyDebt(
      store.db,
      () => clock.now(),
      (m, f) => log.warn(m, f),
    )
    return s
  }

  /** Ids the thread router took for a dedicated worker session: it tracks those claims itself, so they are not persisted here. */
  private routerOwned = new Set<string>()
  /**
   * Per thread: when this session was first told about a message there, with no tool call from it since (ms). Messages the router
   * gave to a thread's own worker are left out (another process reads those) until the router falls back to this session.
   */
  private unseenSince = new Map<string, number>()
  /**
   * Per thread: the owner messages told to this session since its last tool call (what `oldestUnseenAt` is the start of). A tool call
   * or `take` empties it, so a message Main already took in is never in it (`pending` is not that: it outlives a tool call).
   */
  private unseenList = new Map<string, string[]>()
  /** Messages the router is handing to this session, by id, with their thread: not unseen until they got here (`reachedMain`). */
  private arriving = new Map<string, string>()
  /** Main has claimed this message and not got it yet: the router still hands it over by itself (router.ts). */
  undelivered?: (messageId: string) => boolean
  /** Called when `oldestUnseenAt` may have changed (the live bridge rewrites status.json). */
  onChange?: () => void

  add(thread: string, messageId: string, opts: { persist?: boolean } = {}) {
    const l = this.pending.get(thread) ?? []
    l.push(messageId)
    this.pending.set(thread, l)
    const routed = this.routerOwned.delete(messageId)
    if (!routed) {
      this.markUnseen(thread)
      this.noteUnseen(thread, messageId)
    }
    if (opts.persist === false || routed) return
    this.track(thread, messageId)
  }

  /**
   * The router hands this session a message a thread's own worker did not claim in time: it is this session's to answer now. It is not
   * unseen yet: the hand-over can fail or hang, and the Mac would take the wait for a stuck Main (press Esc, ask for a second copy, tell
   * the owner to send it again) while Main never had it. `reachedMain` ends that.
   */
  heldForMain(thread: string, messageId: string) {
    this.arriving.set(messageId, thread)
    this.track(thread, messageId)
  }

  /** That hand-over succeeded: unseen from now. Nothing when a tool call has come meanwhile (Main is reading). */
  reachedMain(messageId: string) {
    const thread = this.arriving.get(messageId)
    if (thread === undefined) return
    this.arriving.delete(messageId)
    this.markUnseen(thread)
    this.noteUnseen(thread, messageId)
  }

  /** Any tool call from this session: it is reading and working, so nothing it was told about counts as unseen any more. */
  toolCalled() {
    this.arriving.clear()
    if (this.unseenSince.size === 0) return
    this.unseenSince.clear()
    this.unseenList.clear()
    this.onChange?.()
  }

  private noteUnseen(thread: string, messageId: string) {
    const l = this.unseenList.get(thread) ?? []
    l.push(messageId)
    this.unseenList.set(thread, l)
  }

  private markUnseen(thread: string) {
    if (this.unseenSince.has(thread)) return
    this.unseenSince.set(thread, this.persist?.clock.now() ?? Date.now())
    this.onChange?.()
  }

  /**
   * status.json's `unseen_oldest_at`: the oldest time this session was told about an owner message with no tool call since, or
   * null when there is none. A supervisor reads it to tell a session that stopped reading (packages/protocol supervisor.ts).
   */
  oldestUnseenAt(): string | null {
    let oldest: number | undefined
    for (const at of this.unseenSince.values()) if (oldest === undefined || at < oldest) oldest = at
    return oldest === undefined ? null : new Date(oldest).toISOString()
  }

  private stopAt: number | null = null
  /** A stop the mod carried out for the owner (a session control `stop` answered ok): kept so a missed-turn resend is never made for a turn they stopped. */
  noteStop(at: number) {
    this.stopAt = this.stopAt === null ? at : Math.max(this.stopAt, at)
    this.onChange?.()
  }
  /**
   * The owner stopped the terminal agent's turn that began at `since`: what it had taken in, or was started for, is not reported as
   * unanswered after a restart. A message told to it later and not yet taken in may wait behind that turn, and stays.
   */
  turnStopped(since: number) {
    if (!this.persist) return
    const all = this.read()
    const later = new Set(this.unseenIds())
    const mine = Object.entries(all).filter(([, e]) => e.run === this.run)
    const done = mine.filter(([id, e]) => !later.has(id) || e.at <= since + 1000) // it is noted right after it was told
    for (const [id, e] of done) {
      delete all[id]
      // nor is it sent again with a later message that stalls (main-resend.ts)
      const left = this.unseenList.get(e.thread)?.filter((x) => x !== id) ?? []
      if (left.length) this.unseenList.set(e.thread, left)
      else this.unseenList.delete(e.thread)
      const next = left.flatMap((x) => all[x]?.at ?? [])
      if (next.length) this.unseenSince.set(e.thread, Math.min(...next))
      else if (!left.length) this.unseenSince.delete(e.thread)
    }
    if (done.length) this.write(all)
    this.onChange?.()
  }
  /** After a restart: the last stop the bridge kept (epoch ms as text). */
  restoreStop(raw: string | null | undefined) {
    const n = Number(raw)
    if (raw && Number.isFinite(n)) this.stopAt = n
  }
  /** When the owner last pressed Stop (ISO), null for none since this bridge started (status.json's `last_stop_at`). */
  lastStopAt(): string | null {
    return this.stopAt === null ? null : new Date(this.stopAt).toISOString()
  }

  private resend = newResendMemory()
  /** Every notice on its way to Main (the owner's own are kept for `resendToMain`). */
  hold(n: Notification) {
    holdOwnerNotice(this.resend, n)
  }
  /** The Mac's stall watchdog asked (request file) for the unread owner message to be delivered once more (main-resend.ts). */
  resendToMain(ctx: { paths: BridgePaths; log: Logger; clock: Clock }, deliver: (n: Notification) => Promise<void>) {
    return resendToMain(this.resend, this, ctx, deliver)
  }

  /** The owner messages told to this session since its last tool call: the ones a stall is about, never an earlier, taken-in one. */
  unseenIds(): string[] {
    return [...this.unseenList.values()].flat()
  }

  /** The router handed this message to a thread's own worker session (another process): its claim is the router's to report. */
  routerOwns(messageId: string) {
    if (!messageId) return
    if (this.routerOwned.size > 1000) this.routerOwned.clear() // ids whose owner message never reached add() (a card_action)
    this.routerOwned.add(messageId)
    if (!this.persist) return
    const all = this.read()
    if (delete all[messageId]) this.write(all)
  }

  /** Keep the id in the store only (not the in-memory unread list): the router fell back to this session for it. */
  track(thread: string, messageId: string) {
    if (!this.persist) return
    const all = this.read()
    all[messageId] = { thread, at: this.persist.clock.now(), run: this.run, pid: process.pid }
    const ids = Object.keys(all)
    // oldest first out; an unbounded list would be a slow leak for a session that never answers
    if (ids.length > UNANSWERED_MAX_ENTRIES)
      for (const id of ids
        .sort((x, y) => (all[x]?.at ?? 0) - (all[y]?.at ?? 0))
        .slice(0, ids.length - UNANSWERED_MAX_ENTRIES))
        delete all[id]
    this.write(all)
  }

  /** The owner edited a message before anyone read it: a second delivery would carry the new words. */
  rewritten(n: Notification) {
    if (this.resend.held.has(n.meta.message_id ?? '')) this.hold(n)
  }
  /** The owner withdrew a message before anyone read it: it is not unread, not owed an answer and never sent again. */
  withdrawn(thread: string, messageId: string) {
    const without = (m: Map<string, string[]>) => {
      const l = m.get(thread)?.filter((id) => id !== messageId)
      if (l?.length) m.set(thread, l)
      else m.delete(thread)
    }
    without(this.pending)
    without(this.unseenList)
    if (!this.unseenList.has(thread) && this.unseenSince.delete(thread)) this.onChange?.()
    this.routerOwned.delete(messageId)
    this.resend.held.delete(messageId)
    const all = this.read()
    if (this.persist && delete all[messageId]) this.write(all)
  }

  /** The agent touched the thread (any tool): the owner gets a `seen` receipt. This is NOT an answer; see `answered`. */
  take(thread: string): string[] {
    const l = this.pending.get(thread) ?? []
    this.pending.delete(thread)
    for (const [id, t] of this.arriving) if (t === thread) this.arriving.delete(id)
    this.unseenList.delete(thread)
    if (this.unseenSince.delete(thread)) this.onChange?.()
    return l
  }
  /** Capture the messages a reply can settle before an asynchronous send. */
  unansweredIds(thread: string): Set<string> {
    const ids = new Set<string>(this.debt?.snapshot(thread))
    for (const [id, e] of Object.entries(this.read())) {
      if (e.thread === thread && e.run === this.run) ids.add(id)
    }
    return ids
  }
  /**
   * The agent posted to the thread (a reply, a file, a card): whatever the owner sent before that has been answered, so the
   * stored copy goes. A read or a status line is not an answer: a session that marks "working" and dies mid-task is the
   * main case this exists for.
   */
  answered(thread: string, ids?: ReadonlySet<string>, named?: string) {
    if (ids?.size === 0) return
    this.debt?.settle(thread, ids, 'answered', named)
    if (!this.persist) return
    const all = this.read()
    let changed = false
    for (const [id, e] of Object.entries(all))
      if (e.thread === thread && e.run === this.run && (!ids || ids.has(id))) changed = delete all[id] || changed
    if (changed) this.write(all)
  }
  count(thread: string): number {
    return this.pending.get(thread)?.length ?? 0
  }

  /**
   * Entries an EARLIER process left behind, grouped by thread, newest-first not guaranteed. Removes them from the store
   * (at most once), together with anything over 14 days old. Entries of this run, and of another process that is still alive
   * (a thread's own worker session, a superseded bridge), stay.
   */
  takeUnansweredFromEarlierRuns(
    isAlive: (pid: number) => boolean = pidAlive,
    isQueued: (messageId: string) => boolean = () => false,
    /** What the reply-debt record knows: `done` goes without a word, `waits` stays for a later look. */
    fate: (messageId: string) => 'done' | 'waits' | undefined = () => undefined,
  ): Map<string, string[]> {
    const out = new Map<string, string[]>()
    if (!this.persist) return out
    const now = this.persist.clock.now()
    const all = this.read()
    let changed = false
    for (const [id, e] of Object.entries(all)) {
      if (e.run === this.run) continue
      if (now - e.at > UNANSWERED_MAX_AGE_MS) {
        delete all[id]
        changed = true
        continue
      }
      if (e.pid !== process.pid && isAlive(e.pid)) continue
      const known = fate(id)
      if (known === 'done') {
        delete all[id]
        changed = true
        continue
      }
      // Still waiting in Main's inbox (queued before the restart, never read): this session will be handed it, so it is not lost.
      // It is adopted by this run so the reply this session posts settles it; reporting it would make the agent answer twice (#1433).
      if (isQueued(id)) {
        all[id] = { thread: e.thread, at: e.at, run: this.run, pid: process.pid }
        changed = true
        continue
      }
      if (known === 'waits') continue
      out.set(e.thread, [...(out.get(e.thread) ?? []), id])
      delete all[id]
      changed = true
    }
    if (changed) this.write(all)
    return out
  }

  private read(): Record<string, Pending> {
    try {
      const v = JSON.parse(this.persist?.store.kvGet(UNANSWERED_KEY) ?? '{}') as unknown
      if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
      const out: Record<string, Pending> = {}
      for (const [id, e] of Object.entries(v as Record<string, Partial<Pending>>))
        if (
          typeof e?.thread === 'string' &&
          typeof e.at === 'number' &&
          typeof e.run === 'string' &&
          typeof e.pid === 'number'
        )
          out[id] = { thread: e.thread, at: e.at, run: e.run, pid: e.pid }
      return out
    } catch {
      return {}
    }
  }
  private write(all: Record<string, Pending>) {
    this.persist?.store.kvSet(UNANSWERED_KEY, JSON.stringify(all))
  }
}

export type BridgeContext = {
  independentOfMain?: boolean
  mode: 'live' | 'headless'
  /** Another bridge owns the key (4409) and this one has not rejoined: no tool prompts or live-only tools until it does. */
  superseded?: boolean
  /**
   * Set at the very start of Bridge.stop(), before anything is awaited: nothing more is handed to the agent or a thread's
   * session, and no frame is taken up or acked (stopping.ts).
   */
  closing?: boolean
  env: BridgeEnv
  paths: BridgePaths
  log: Logger
  clock: Clock
  /** The live bridge's folder watches, opened in turn after the hello (bridge.ts); a test's own context has none. */
  watches?: WatchQueue
  config: ConfigFile
  devices: DeviceStore
  store: HistoryStore
  ledger: CardLedger
  /** Live bridge only: arms the expiry timers. Headless processes leave it unset; the live bridge syncs from the ledger. */
  expiry?: CardExpiry
  /** Claude Code permission prompts as cards (docs/CLAUDE-CODE.md C3). Always present; it does nothing unless enabled. */
  permission: PermissionRelay
  media: MediaStore
  http: RelayHttp
  transport: Transport
  seen: SeenTracker
  /** The Talos mod's link (C2.3): `talos_mod_*` tools, session state and inventory, the C3.4 event feed. */
  mod: ModLink
  /** Plan usage from main and every thread session, newest per kind (router/usage-pool.ts). Live bridge only. */
  usage?: import('./router/usage-pool.ts').UsagePool
  /** App controls for the live Claude session (C4): policy check, queue for the mod, recorded result. */
  session: SessionControls
  /** One small Claude call that turns a new thread's first message into a short name (thread-namer.ts); absent = the first words stay. */
  threadNamer?: import('./thread-namer.ts').ThreadNamer
  /** Schedules (docs/SCHEDULES.md): present in live and headless mode; loops and writes only ever run when live and gated. */
  schedules?: ScheduleService
  /** O1: settings the agent may PROPOSE (a card the owner approves, applied by the bridge). Live main session only. */
  configProposals?: ConfigProposals
  /** Needs-you prompts: a card for a known dialog in a thread session (docs/OPTION-C.md). Live main session only. */
  dialogs?: DialogCards
  /** An open AskUserQuestion mirrored as cards and answered through its hook (permission/question.ts): the live main bridge only. */
  questions?: import('./permission/question.ts').QuestionAsks
  /** Which thread asks are on a card their own hook raised, for the supervisor (permission/hook-card-file.ts): the live main bridge only. */
  hookCards?: import('./permission/hook-card-file.ts').HookCards
  /** Screen helper consent: one card per app per Mac (screen-consent.ts). Live main session only. */
  screenConsent?: import('./screen-consent.ts').ScreenConsent
  /** Consent cards for a permission-mode change the owner has not said yes to (permission-mode.ts). Live main session only. */
  permissionModeConsent?: import('./permission-mode.ts').PermissionModeConsent
  /** The kit's "ask first" rules as cards (action-rule-asks.ts): live main bridge only. */
  actionRuleAsks?: import('./action-rule-asks.ts').ActionRuleAsks
  /** v2 features: set by WP-V2, WP-V5 and WP-V1; absent = the read answers a fixed error. */
  search?: SearchService
  memory?: MemoryService
  /** The SDK thread's trace, for the signed `thread.trace.request` read. */
  threadTrace?: ThreadTraceService
  health?: HealthService
  /** Read aloud on request (the play button): set by a live bridge; absent = the read answers a fixed error. */
  speak?: SpeakServiceSeam
  handsfree?: import('./handsfree/service.ts').Handsfree
  /** Settings, Voice on this Mac (src/voice/**): set by a live main bridge on a Mac; absent = `voice.local` answers a fixed error. */
  voiceLocal?: import('./v2-seams.ts').VoiceLocalSeam
  /** Settings, Other agents (src/other-agents/signin.ts): set by a live main bridge on a Mac; absent = `agent.signin` answers a fixed error. */
  agentSignIn?: import('./other-agents/signin.ts').AgentSignIn
  /** Whether the Mac app's run channel is connected (`run-pane/1`; pane-run.ts): live main bridge only. */
  paneRun?: import('./pane-run.ts').PaneChannel
  /** The folder picker's lister (live main bridge only); absent = `fs.list` answers a fixed error. */
  folders?: FolderServiceSeam
  /** The Files pane's fenced list and read of a thread's folder (live main bridge only); absent = `files.*` answers a fixed error. */
  files?: FilesServiceSeam
  /** The thread's AGENTS.md in its settings (src/files/agents-md.ts; live main bridge only); absent = `agents_md.*` answers a fixed error. */
  agentsMd?: import('./files/agents-md.ts').AgentsMdService
  /** Uploads into a thread's folder (src/files/put.ts; live main bridge only); absent = `files.put` answers a fixed error. */
  filesPut?: import('./files/put.ts').FilesPutService
  /** A folder dropped in the Mac app (src/files/folder-drop.ts; live main bridge on a Mac only); absent = `files.folder` answers a fixed error. */
  folderDrop?: import('./files/folder-drop.ts').FolderDropService
  /** Edits and withdraws owner messages nobody has read yet (waiting-messages.ts); present on a live main bridge. */
  waiting?: import('./waiting-messages.ts').WaitingMessages
  /** The owner's lists: answers the app and tells the relay what changed (widgets/service.ts); present on a live main bridge. */
  widgets?: import('./widgets/service.ts').WidgetService
  /** The files sent in Talos, from history (src/files/sent.ts); absent = `files.sent` answers a fixed error. */
  filesSent?: import('./files/sent.ts').FilesSentService
  /** Which folders Memory's Notes show, picked in Settings (src/memory/roots.ts): a live main bridge. */
  memoryRoots?: import('./memory/roots.ts').MemoryRoots
  /** The tools the owner added from the app (src/mcp-added/service.ts): a live main bridge. */
  mcpAdded?: import('./mcp-added/service.ts').McpAdded
  /** The Memory view's Nyx sign-in and reads (src/nyx-signin.ts): a live main bridge; `available` only with `memory.nyx_url` saved. */
  nyxRead?: import('./nyx-signin.ts').NyxClient
  /** Nyx added to agents (src/nyx-agents): a live main bridge, with its own `agents` grant. */
  nyxAgents?: import('./nyx-agents/service.ts').NyxAgents
  /** The bug reporter's read of versions, filed errors and the cleaned log tail (live main bridge only); absent = `bug.context` answers a fixed error. */
  bugContext?: BugContextSeam
  /** The remote terminal's read-only view of the agent's pane (src/term): the live main bridge with tmux. Absent elsewhere. */
  term?: import('./term/service.ts').TermService
  /** The session's pane, for a built-in typed into it (session/typed-command.ts): the live main bridge with tmux. Absent elsewhere. */
  panes?: import('./session/typed-command.ts').PaneIO
  /** The browser panel (src/browser): the live main bridge that runs the browser. Absent elsewhere. */
  browser?: import('./browser/view.ts').BrowserService
  /** The card that offers to import the owner's Chrome logins into that browser. Live main bridge with a browser only. */
  chromeImport?: import('./browser/import-cards.ts').ChromeImportCards
  /** MCP apps (docs/APPS.md): present on a live bridge; it answers app requests with a fixed refusal while the feature is off. */
  apps?: AppService
  /** Problem reports (docs/ERRORS.md): the live main bridge files them; absent elsewhere. */
  problems?: import('./problems/service.ts').ProblemService
  /** Tells Main what the bridge learned itself, once per key and across a restart (src/main-wake): the live main bridge only. */
  mainWake?: import('./main-wake/service.ts').MainWake
  /** Linked agents (src/peer): `peer_send` and the inbound ledger. The live main bridge only. */
  peers?: import('./peer/service.ts').PeerService
  /** Slack bot tokens and the `slack_reply` status key (slack-bots.ts): the live main bridge only. */
  slackBots?: import('./slack-bots.ts').SlackBots
  /** `slack_reply` and `slack_whoami`: the record check, the approval card and the send (slack-reply.ts): the live main bridge only. */
  slackReply?: import('./slack-reply.ts').SlackReply
  /** `share_page`: the card and the link (page-share.ts): the live main bridge only. */
  pageShare?: import('./page-share.ts').PageShare
  /** Option C worker mode (docs/OPTION-C.md): this process is the named thread's own session. */
  worker?: {
    thread: string /** The connection to main's hub: the Schedules tools ask main through it. */
    hub?: import('./hub/client.ts').HubClient
  }
  /** Live bridge only: reaches thread leads for the `handoff` tool (router.ts). */
  leads?: { unreachable(thread: string): string | undefined; deliver(): Promise<void> }
  /** Live bridge only: a thread's session said hello and the hub verified it; the router reads the supervisor's file again (router.ts). */
  workerHello?: (thread: string) => void
  /** Main's folder and recent hand-overs (session-activity.ts): the live main bridge only. */
  mainSession?: import('./session-activity.ts').MainSession
  /** The private card for a password or key (secrets/service.ts): the live main bridge only. */
  secretCards?: import('./secrets/service.ts').SecretCards
  /** The "waiting on you" notice for the gaps with no card (the Notification hook; permission/needs-you-notice.ts). */
  needsYou?: import('./permission/needs-you-notice.ts').NeedsYouNotices
  /** "Add plugin to agent": the card and the install on the owner's tap (plugins/agent-plugins.ts): the live main bridge only. */
  agentPlugins?: import('./plugins/agent-plugins.ts').AgentPlugins
  /** The offer to send a turn an update cut off again (router/update-resend.ts): the live main bridge only. */
  updateResend?: import('./router/update-resend.ts').UpdateResendCards
  /** Device removals the relay has not taken yet (owed-removals.ts, `removalsOf`). */
  removals?: import('./owed-removals.ts').OwedRemovals
  /** The live main bridge: one push per turn end on a dedicated thread (router/turn-push.ts); the hub silences the turn's replies through it. */
  turnPush?: import('./router/turn-push.ts').TurnPush
  /** The card for a thread session that stopped on an API error or a refusal (router/session-error-cards.ts): the live main bridge only. */
  sessionErrors?: import('./router/session-error-cards.ts').SessionErrorCards
  /** Messages a thread's own session did not take, parked for the owner with one card per set (router/thread-offers.ts): the live main bridge only. */
  threadOffers?: import('./router/thread-offers.ts').ThreadOffers
  /** Linked agents (peer/address-ask.ts): the ask that holds waiting messages when an agent's address changes. Live main bridge only. */
  peerAddressAsk?: import('./peer/address-ask.ts').PeerAddressAsk
  /** A wake file is ready for the supervisor that hosts this bridge. */
  wakeSupervisor?: () => void
  /** Pushes a channel notification into the Claude session. A no-op in headless mode. */
  emit: (n: Notification) => Promise<void>
}

export function threadRef(ctx: BridgeContext, id: string): ThreadRef {
  const t = ctx.config.thread(id)
  return { id, name: t?.name ?? id }
}

/**
 * Where proactive messages go when no thread is named. A headless `claude -p` job that Chronos started (CHRONOS_JOB set)
 * posts to that job's result thread instead (docs/SCHEDULES.md S3.6).
 */
export function defaultThreadRef(ctx: BridgeContext): ThreadRef {
  return threadRef(ctx, ctx.schedules?.headlessJobThread() ?? ctx.config.config.default_thread)
}

/** Sends `receipt{seen}` for owner messages in `thread` the agent had not touched yet. */
export function touchThread(ctx: BridgeContext, thread: string) {
  for (const id of ctx.seen.take(thread)) {
    ctx.transport.sendEphemeral(receiptFrame(ctx.clock.now(), id, 'seen'))
  }
}

const AGENT_TEXT_KEY = 'agent_text:'

/** Forgets the agent's wording of every message that is gone: it may hold what the message left out (a share link's password). */
export function dropAgentTexts(store: Pick<BridgeContext['store'], 'db'>): void {
  store.db
    .query(
      "DELETE FROM kv WHERE key >= 'agent_text:' AND key < 'agent_text;' AND substr(key, 12) NOT IN (SELECT id FROM messages)",
    )
    .run()
}

/** What the agent reads of a message in the history: a notice's `agentText` when it has one, else its text. */
export const agentReads = (ctx: BridgeContext, m: { id: string; text?: string | undefined }): string | undefined =>
  ctx.store.kvGet(AGENT_TEXT_KEY + m.id) ?? m.text

/**
 * A notice from the bridge itself (device pinned/revoked): a `system` row in the app and, when
 * wanted, a `system` notification to the agent.
 */
export async function postSystemNotice(
  ctx: BridgeContext,
  text: string,
  opts: {
    toAgent?: boolean
    /**
     * The agent's own wording, now and whenever it reads the thread again: the person's line in `text` has no warning labels.
     * Without `toAgent` it starts no turn: it comes with the owner's next message in the thread (clock-meta.ts `system_notice`).
     */
    agentText?: string
    /** The card this answers (notify.ts `systemNotification`). */
    card?: string
    thread?: ThreadRef
    id?: string
    handoff?: MessageT['handoff']
    rewindAfterSeq?: number
    rewindThroughSeq?: number
    /** Buttons the row offers (the quiet-agent notice's Open terminal): client-side only, no authority (protocol MessageAction). */
    actions?: MessageT['actions']
    /** The agent changed a setting that decides which alerts reach the owner: pushed through quiet hours (frames.ts). */
    settingsChanged?: boolean
    /** The owner edited or withdrew a message nobody had read (waiting-messages.ts): the app applies it to its copy. */
    waitingChange?: MessageT['waiting_change']
    /** A send made without a card because its kind is always allowed: pushed through quiet hours (always-allow.ts). */
    sentAlwaysAllowed?: boolean
    /** The fixed notice of an opened shell, from this device: pushed to every OTHER device through quiet hours (frames.ts `shell_opened`). */
    shellOpened?: string
    /** Posted to the thread without a phone notification (always-allow passes, owner 2026-11-15). */
    silent?: boolean
    /** Let a caller retry a notice that the transport did not queue. */
    throwIfUnsent?: boolean
    /** Called as soon as the notice is in the outbox, before the relay answers: from here it is sent, also after a restart. */
    onQueued?: () => void
  } = {},
) {
  const now = ctx.clock.now()
  const thread = opts.thread ?? defaultThreadRef(ctx)
  const message: MessageT = {
    id: opts.id ?? newId('m'),
    thread_id: thread.id,
    author: 'system',
    kind: 'text',
    text: ctx.env && !ctx.env.relayUrl ? withoutPages(text) : text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date(now).toISOString(),
    ...(opts.handoff ? { handoff: opts.handoff } : {}),
    ...(opts.rewindAfterSeq !== undefined ? { rewind_after_seq: opts.rewindAfterSeq } : {}),
    ...(opts.rewindThroughSeq !== undefined ? { rewind_through_seq: opts.rewindThroughSeq } : {}),
    ...(opts.actions ? { actions: opts.actions } : {}),
    ...(opts.waitingChange ? { waiting_change: opts.waitingChange } : {}),
  }
  if (opts.agentText !== undefined) {
    ctx.store.kvSet(AGENT_TEXT_KEY + message.id, opts.agentText)
    if (!opts.toAgent) ctx.store.kvSet(`agent_later:${message.id}`, opts.agentText)
  }
  ctx.store.addMessage(message)
  const frame = replyFrame(now, message, {
    ...(opts.silent ? { silent: true } : {}),
    ...(opts.settingsChanged ? { settings_changed: true } : {}),
    ...(opts.sentAlwaysAllowed ? { sent_always_allowed: true } : {}),
    ...(opts.shellOpened ? { shell_opened: opts.shellOpened } : {}),
  }) as Frame
  try {
    const sending = ctx.transport.sendDurable(frame) // the outbox row is written before it returns
    if (opts.onQueued && ctx.store.outboxGet(frame.id)) opts.onQueued()
    await sending
  } catch (e) {
    if (opts.throwIfUnsent && !ctx.store.outboxGet(frame.id)) {
      ctx.store.deleteMessage(message.id)
      throw e
    }
    ctx.log.warn('system notice not sent', { error: (e as Error).message })
  }
  if (opts.toAgent) {
    await ctx.emit(
      systemNotification({
        thread,
        text: opts.agentText ?? text,
        ts: message.created_at,
        id: message.id,
        card: opts.card,
      }),
    )
  }
}

/** Is the owner message still in Main's inbox (queued, not yet acknowledged by Main's next read)? */
export function queuedForMain(ctx: BridgeContext, messageId: string): boolean {
  try {
    return !!ctx.store.db
      .query("SELECT 1 FROM main_inbound WHERE json_extract(notification,'$.meta.message_id')=? LIMIT 1")
      .get(messageId)
  } catch {
    return false // no inbox table yet
  }
}

/**
 * D39: tell the owner (a line in the thread) and the agent (a system notification) about owner messages an
 * EARLIER session was handed and never touched. The caller asks once per process, and again only while this returns true: SDK
 * Main outlives the bridge, so a message it has read and still owes is not lost, and is looked at again until it is answered or
 * given up. This only ever looks at entries stamped by a different run. The message is not sent again: the agent decides. "May
 * not have been answered", because a superseded bridge can look the same.
 */
export async function reportUnansweredFromEarlierRuns(ctx: BridgeContext): Promise<boolean> {
  if (ctx.mode !== 'live' || ctx.worker) return false
  let waits = false
  const due: string[] = []
  const byThread = ctx.seen.takeUnansweredFromEarlierRuns(
    undefined,
    // one still being handed over is tried again by itself: never "send it again"
    (id) => queuedForMain(ctx, id) || ctx.seen.undelivered?.(id) === true,
    (id) => {
      const state = ctx.seen.debt?.get(id)?.state
      // `posted`: the owner was told already, by the row of the reply-debt report
      if (state === 'answered' || state === 'no_answer' || state === 'posted') return 'done'
      if (!ctx.env.mainSdk || state === undefined || state === 'abandoned') return undefined
      // Main's turn ended without an answer. With a relay the router's look posts that row; without one nothing does, so it is told here.
      if (state === 'due' && !ctx.env.relayUrl) {
        due.push(id)
        return undefined
      }
      waits = true
      return 'waits'
    },
  )
  if (byThread.size === 0) return waits
  if (due.length) ctx.seen.debt?.set(due, 'posted') // told now: a relay added later does not bring it up again
  const total = [...byThread.values()].reduce((n, ids) => n + ids.length, 0)
  const many = total > 1
  // One line however many threads: in that thread when it is only one, else in the default thread.
  const thread = byThread.size === 1 ? ([...byThread.keys()][0] as string) : defaultThreadRef(ctx).id
  const where = byThread.size > 1 ? ` in ${byThread.size} threads` : ''
  const text = `${many ? `${total} messages` : 'A message'}${where} you sent may not have been answered: the session on ${say({ mac: 'your Mac', linux: 'your computer' })} stopped while ${many ? 'they were' : 'it was'} being handled. Send ${many ? 'them' : 'it'} again if ${many ? 'they still matter' : 'it still matters'}.`
  try {
    await postSystemNotice(ctx, text, { toAgent: true, thread: threadRef(ctx, thread) })
  } catch (e) {
    ctx.log.warn('unanswered notice not posted', { error: (e as Error).message })
  }
  return waits
}
