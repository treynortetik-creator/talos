// In-memory TalosClient seeded from the protocol fixtures. Seam: frozen after WP0 (WP8 may edit).
// Used by WP4 and WP7 (`VITE_FAKE=1`) and by WP6 until the socket client lands. It behaves like a Mac that is online and,
// importantly, as strictly as the spec: the checks WP7's acceptance tests exercise (hash, state, expiry, edit
// rules, config allowlist, config_conflict) really reject, so those tests cannot pass vacuously.

import { listSetupSpecs } from '@talos-app/integrations/catalog'
import {
  AgentConfig,
  type AgentConfigT,
  ASK_FILES_FEATURE,
  type AttachmentRefT,
  activeThreadsIssue,
  applyCardEdits,
  applyMergePatch,
  askAgainMessageId,
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_POINT_FEATURE,
  BROWSER_VIEW_FEATURE,
  BUG_WEBHOOK_URL_RULE,
  type BugReportBodyT,
  bindingFrom,
  bugWebhookUrlOk,
  Card,
  type CardT,
  checkConfigPatch,
  checkEditAllowed,
  clearUnswitchedSessions,
  createDeviceKey,
  dedicatedPatchIssue,
  type ErrorCodeT,
  FILES_EDIT_FEATURE,
  type FrameOf,
  type FrameType,
  folderSame,
  HOST_MAC_FEATURE,
  InboxItem,
  type InboxItemT,
  type JwkP256T,
  MAC_UPDATE_TEXT,
  Message,
  type MessageT,
  newConnectionId,
  newId,
  newThreadNameIssue,
  newUlid,
  ownValue,
  PROJECTS_FEATURE,
  payloadHash,
  projectIssue,
  READINESS_FEATURE,
  RECOVER_SENT_TEXT,
  type RouteRes,
  resolveThreadsPatch,
  reusedThreadIssue,
  SECRET_CARD_FEATURE,
  SECRET_NEW_FEATURE,
  SESSION_TYPE_COMMAND_FEATURE,
  SESSION_TYPE_SKILL_FEATURE,
  SETTINGS_LOCK_FEATURE,
  sessionFieldsIssue,
  settleProjects,
  shownWebhookHost,
  signOwnerFrame,
  stripDeviceHidden,
  subThreadPatchIssue,
  TERM_SHELL_FEATURE,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
  THREAD_TRACE_FEATURE,
  THREAD_TRACE_PAGE_FEATURE,
  textTypeOfFile,
  threadPatchIssue,
  threadRemovalIssue,
  withDeletedThreads,
  writeSwitchOnFirstUse,
} from '@talos-app/protocol'
import cardFixture from '@talos-app/protocol/fixtures/frames/card.create.json'
import inboxFixture from '@talos-app/protocol/fixtures/frames/inbox.item.json'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { createStore } from 'zustand/vanilla'
import { isPriority, tabCounts } from '../features/inbox/logic.ts'
import {
  type CardResolveInput,
  type ClientState,
  initialClientState,
  NoAnswerError,
  NotSentError,
  type SendResult,
  type TalosApi,
  type TalosClient,
  TalosClientError,
} from './client.ts'
import { endNeedsYou } from './endNeedsYou.ts'
import { createFakeAgentSignIn, type FakeAgentSignIn } from './fakeAgentSignIn.ts'
import { createFakeAgentsMd, type FakeAgentsMd, type FakeAgentsMdSeed } from './fakeAgentsMd.ts'
import { createFakeAlwaysTools } from './fakeAlwaysTools.ts'
import { createFakeBrowser, type FakeBrowser } from './fakeBrowser.ts'
import { checkFields, missingRequired } from './fakeConnectionFields.ts'
import { DEMO_FILES, fakeDoneText, makesLinkCode } from './fakeDemo.ts'
import { createFakeFilesSent } from './fakeFilesSent.ts'
import { createFakeMcpAdded } from './fakeMcpAdded.ts'
import { createFakeMemoryFolders } from './fakeMemoryFolders.ts'
import { createFakeNyxRead } from './fakeNyxRead.ts'
import { createFakeSchedules, type FakeSchedulesClient } from './fakeSchedules.ts'
import { createFakeSecretFor, type FakeSecret } from './fakeSecret.ts'
import { createFakeSession, type FakeAgentsMode, type FakeModMode, type FakeSession } from './fakeSession.ts'
import { createFakeTerm, type FakeTerm } from './fakeTerm.ts'
import { createFakeTrace, type FakeTrace } from './fakeTrace.ts'
import {
  createFakeFiles,
  createFakeFolders,
  createFakeMemory,
  createFakeSearch,
  createFakeSpeak,
  type FakeFiles,
  type FakeFilesTree,
  type FakeFolders,
  type FakeFolderTree,
} from './fakeV2.ts'
import { createFakeVoiceLocal, type FakeVoiceLocal } from './fakeVoiceLocal.ts'
import { HttpError } from './http.ts'
import { withSleep } from './lastUsed.ts'
import { createThreadWindow } from './threadWindow.ts'
import type { TraceClient } from './traceClient.ts'
import { quietUnread, withoutDeleted } from './unreadUpdate.ts'
import type {
  AgentsMdClient,
  BugReportClient,
  FilesClient,
  FolderClient,
  MemoryClient,
  SearchClient,
  SpeakClient,
} from './v2Client.ts'

export type FakeClientOptions = {
  /** Milliseconds before the fake agent answers. 0 = next tick. */
  replyDelayMs?: number
  /** Start with the Mac offline (presence.bridge_online=false). */
  macOffline?: boolean
  /** Start as if the relay's first `ready` had landed (the answer buttons wait for it). */
  ready?: boolean
  /** Which computer the fake agent runs on (lib/hostWords.ts): a Mac by default; 'none' plays an older bridge. */
  host?: 'mac' | 'none'
  /** An older Mac that does not list voice-local/1 (Settings > Voice hides the local-voice controls). */
  noVoiceLocal?: boolean
  now?: () => number
  /** CC-C3: the scripted Claude Code session. 'live' (default), 'offline' (mod lapsed) or 'absent' (no mod ever). */
  mod?: FakeModMode
  /** docs/SUBAGENTS.md: the agents snapshot the fake mod sends ('none' by default: a mod without `agents`). */
  agents?: FakeAgentsMode
  /** The folders the fake Mac lists for the folder picker. Default: a small made-up home (`/Users/alex`). */
  folders?: FakeFolderTree
  /** The thread folders the fake Mac's Files pane shows. Default: DEMO_FILES. */
  files?: FakeFilesTree
  /** AGENTS.md of threads that have one on the fake Mac already. */
  agentsMd?: FakeAgentsMdSeed
  /** Read aloud: 'pieces' is a Mac with a voice that reads a message in pieces (createFakeSpeak); default, no voice set up. */
  voice?: 'pieces'
}

/** Seeds: a config, two threads, one pending high-risk card, one inbox item, one agent message. */
export function seedState(): ClientState {
  // the fake Mac deletes archived threads, so it sends `deleted_threads` as a new Mac does
  const config = { ...AgentConfig.parse(readyFixture.agent_config), deleted_threads: [] as string[] }
  const card = Card.parse((cardFixture as { card: unknown }).card)
  const item = InboxItem.parse((inboxFixture as { item: unknown }).item)
  const hello: MessageT = Message.parse({
    id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4AA',
    thread_id: 'general',
    seq: 1,
    author: 'agent',
    kind: 'text',
    text: 'Hi. I am a fake agent. Say something and I will echo it.',
    created_at: '2026-10-28T15:00:00.000Z',
  })
  return {
    ...initialClientState(),
    connection: 'online',
    devicePinned: true,
    deviceId: 'd_k3j2h4g5f6d7s2a7q2w3',
    presence: {
      bridge_online: true,
      last_seen: '2026-10-28T15:00:00.000Z',
      queue_depth: 0,
      features: [
        'plugin-add/1', // the bridge's: the Settings plugin form
        HOST_MAC_FEATURE, // fake mode plays a Mac (lib/hostWords.ts)
        SETTINGS_LOCK_FEATURE, // the fake bridge reads Lock Talos settings
        'schedules/1',
        'schedules/2',
        'heartbeat/1',
        'session/1',
        SESSION_TYPE_COMMAND_FEATURE, // the fake Mac types a built-in into its session
        SESSION_TYPE_SKILL_FEATURE, // and a skill, under its own source
        'driving/1',
        'search/1',
        'memory/1',
        'memory-graph/1',
        'threads/2',
        PROJECTS_FEATURE, // the fake Mac starts projects, and makes their folders
        'speak/1',
        'folders/1',
        'files/1',
        'agents-md/1',
        'files-put/1',
        FILES_EDIT_FEATURE,
        'files-sent/1',
        'memory-roots/1',
        READINESS_FEATURE,
        THREAD_TRACE_FEATURE, // the fake Mac keeps an SDK thread's trace (lib/fakeTrace.ts)
        THREAD_TRACE_PAGE_FEATURE, // and pages it back from the newest
        'voice-local/1',
        'run/1',
        'themes/2',
        'themes/3',
        TERM_VIEW_FEATURE, // the fake Mac shows its pane (lib/fakeTerm.ts)
        TERM_TYPE_FEATURE, // and takes keys into it
        TERM_SHELL_FEATURE, // and opens a shell on the Mac app
        BROWSER_VIEW_FEATURE, // and shows its browser (lib/fakeBrowser.ts)
        BROWSER_POINT_FEATURE,
        BROWSER_CLICK_MODS_FEATURE, // and takes a click's modifiers
      ],
      features_at: '2026-10-28T15:00:00.000Z',
    },
    relayFeatures: [
      FILES_EDIT_FEATURE,
      READINESS_FEATURE,
      SECRET_NEW_FEATURE,
      SECRET_CARD_FEATURE, // the relay carries the private card's sealed value; the fake Mac keeps it (lib/fakeSecret.ts)
      ASK_FILES_FEATURE,
      THREAD_TRACE_PAGE_FEATURE,
      'schedules/1',
      'schedules/2',
      'heartbeat/1',
      'health/1',
      'share/1',
      BROWSER_VIEW_FEATURE,
      BROWSER_CLICK_MODS_FEATURE,
      BROWSER_POINT_FEATURE,
      TERM_VIEW_FEATURE,
      TERM_TYPE_FEATURE,
      TERM_SHELL_FEATURE,
      BROWSER_VIEW_FEATURE,
    ],
    config,
    threads: config.threads,
    messages: { general: [hello] },
    unread: { general: 1 },
    cards: [card],
    inbox: [item],
    lastSeq: 1,
  }
}

/** The made-up Mac's pairing code for an approved `peer link` card (a neutral example host, a made-up token). */
export const FAKE_LINK_CODE = `talos-link:relay.example.com/cn_${'Zq7fake'.padEnd(22, 'A')}/${'fake-code-'.padEnd(43, 'A')}`

/** The made-up Mac the fake client lists folders from (VITE_FAKE=1 and the web tests). */
export const DEMO_FOLDERS: FakeFolderTree = {
  home: '/Users/alex',
  agentDir: '/Users/alex/talos-agent',
  tree: {
    '/Users/alex': ['Documents', 'Projects', 'talos-agent', '.config'],
    '/Users/alex/Documents': ['Taxes', 'Travel'],
    '/Users/alex/Projects': ['alpha', 'beta', '.git'],
    '/Users/alex/Projects/alpha': ['src', 'docs'],
    '/Users/alex/Projects/beta': [],
    '/Users/alex/Projects/alpha/src': [],
    '/Users/alex/Projects/alpha/docs': [],
    '/Users/alex/Documents/Taxes': [],
    '/Users/alex/Documents/Travel': [],
    '/Users/alex/talos-agent': ['notes'],
  },
}

export type FakeClient = TalosClient & {
  discardMessage(id: string): Promise<void>
  /** Every owner frame the client signed, in order (raw objects, as they would go on the wire). */
  readonly sent: Array<Record<string, unknown>>
  /** Public half of the fake device key, for verifying `sent` in tests. */
  publicJwk(): Promise<JwkP256T>
  /**
   * The next `patchConfig` rejects with this code (simulate `config_conflict` and friends), then behaves again. `how`: as the
   * real client refuses a change that never left the phone ('not_sent') or one whose answer the dropped socket lost ('no_answer').
   */
  failNextPatchWith(code: ErrorCodeT, message?: string, how?: 'not_sent' | 'no_answer'): void
  /** This device's link to the relay, as the real client reports it (the Mac's presence is setMacOnline). */
  setConnection(state: ClientState['connection']): void
  /** The next `sendAppRequest` rejects with this code (a relay `error{ref}`), then behaves again. */
  failNextAppRequestWith(code: ErrorCodeT): void
  /** The Mac's answer to the next `agent.recover` is a failure with this text. */
  failNextRecoverWith(text: string): void
  /** The next agent.recover gets no answer at all (the Mac is slow or gone). */
  silenceNextRecover(): void
  /** Pushes a frame to `onFrame` listeners as if the relay sent it (does not touch the store). */
  emit<T extends FrameType>(type: T, fields: Omit<FrameOf<T>, 'v' | 'type' | 'id' | 'ts'>): void
  setMacOnline(online: boolean): void
  readonly schedules: FakeSchedulesClient
  readonly search: SearchClient
  readonly memory: MemoryClient
  readonly speak: SpeakClient
  readonly folders: FolderClient
  readonly files: FilesClient
  readonly agentsMd: AgentsMdClient
  /** The fake Mac's AGENTS.md files, for tests. */
  readonly fakeAgentsMd: FakeAgentsMd
  /** The fake Mac's thread folders for the Files pane: fail the next call, add a file, see the calls. */
  readonly fakeFiles: FakeFiles
  /** The bug reporter: answers `context` from a made-up Mac and keeps what `send` was given, for tests to read. */
  readonly bugs: BugReportClient
  readonly bugReports: Array<{ report: BugReportBodyT; picture: { type: string; bytes: Uint8Array } }>
  /** The fake Mac's folders: fail the next listing, change a folder's contents. */
  readonly fakeFolders: FakeFolders
  readonly fakeVoiceLocal: FakeVoiceLocal
  readonly agentSignIn: FakeAgentSignIn
  /** CC-C3: scripted Claude Code session (state, inventory, control answers). */
  readonly session: FakeSession
  /** The made-up tmux pane behind the terminal view: print into it, make the relay drop output, end the view. */
  readonly fakeTerm: FakeTerm
  /** The made-up trace behind "Behind the curtain": add an item, set the streaming text, fail the next read. */
  readonly fakeTrace: FakeTrace
  readonly secret: FakeSecret
  readonly trace: TraceClient
  /** The made-up browser behind the Browser panel: its tabs and pages, what it was sent, closing the view. */
  readonly fakeBrowser: FakeBrowser
  /** The fake bridge raises a tool-permission card for the agent's call (a stored Always allow never answers it: Claude Code does, from its settings file). */
  raisePermissionCard(card: CardT): void
}

export function createFakeClient(opts: FakeClientOptions = {}): FakeClient {
  let lastWorkers: unknown
  const now = opts.now ?? Date.now
  const previews = new Map<string, string>()
  const state = seedState()
  if (opts.ready) state.readySeq = 1
  if (opts.noVoiceLocal)
    state.presence = {
      ...state.presence,
      features: (state.presence.features ?? []).filter((f) => f !== 'voice-local/1'),
    }
  if (opts.macOffline) state.presence = { ...state.presence, bridge_online: false }
  if (opts.host === 'none')
    state.presence = {
      ...state.presence,
      features: (state.presence.features ?? []).filter((f) => f !== HOST_MAC_FEATURE),
    }
  const store = createStore<ClientState>(() => state)
  const fakeVoiceLocal = createFakeVoiceLocal({ macOnline: () => store.getState().presence.bridge_online })
  // Like the real client: a send is 'sent' while the socket to the relay is up, whether or not the Mac is online, and
  // 'queued' only when the socket is down.
  const sendState = (): SendResult['state'] => {
    if (!store.getState().devicePinned) return 'held_unpinned'
    return store.getState().connection === 'online' ? 'sent' : 'queued'
  }
  const sent: Array<Record<string, unknown>> = []
  const keyPromise = createDeviceKey()
  const fakeFolders = createFakeFolders(
    { macOnline: () => store.getState().presence.bridge_online },
    opts.folders ?? DEMO_FOLDERS,
  )
  const memory = createFakeMemory({ macOnline: () => store.getState().presence.bridge_online })
  const fakeFiles = createFakeFiles(
    { macOnline: () => store.getState().presence.bridge_online, editNote: memory.editNote },
    opts.files ?? DEMO_FILES,
  )
  // the Files sheet's list of files sent in Talos (fakeFilesSent.ts), beside the folder reads
  fakeFiles.sent = createFakeFilesSent({
    macOnline: () => store.getState().presence.bridge_online,
    knownThread: (id) => store.getState().threads.some((t) => t.id === id),
  }).sent
  const fakeAgentsMd = createFakeAgentsMd(
    {
      macOnline: () => store.getState().presence.bridge_online,
      ownFolder: (id) => {
        const t = store.getState().config?.threads.find((x) => x.id === id)
        const cwd = t?.session_opts?.cwd
        // a sub-thread in its parent's folder (the same one) uses the parent's file, as the bridge's agentsMdFolderFor says
        const parentCwd = store.getState().config?.threads.find((x) => x.id === t?.parent_id)?.session_opts?.cwd
        if (typeof cwd === 'string' && typeof parentCwd === 'string' && folderSame(cwd, parentCwd)) return false
        return t?.session === 'dedicated' && typeof cwd === 'string'
      },
    },
    opts.agentsMd,
  )
  const bugReports: Array<{ report: BugReportBodyT; picture: { type: string; bytes: Uint8Array } }> = []
  const bugs: BugReportClient = {
    async context() {
      if (!store.getState().presence.bridge_online) throw new TalosClientError('mac_offline', 'Your Mac is away.')
      return {
        bridgeVersion: '0.4.2',
        claudeCode: '2.1.312',
        recentErrors: ['web: TypeError: x is not a function', 'relay: Error: socket closed (x2)'],
        logs: '2026-11-10T04:00:00.000Z info     bridge up\n2026-11-10T04:00:01.000Z warn     relay slow',
      }
    },
    async send(report, picture) {
      bugReports.push({ report, picture })
      return { id: newUlid() }
    },
    // like the relay: the webhook's host when the fake Mac has an address (the fake relay always has the secret), else nowhere
    async destination() {
      return fakeWebhookUrl
        ? { to: 'webhook', host: shownWebhookHost(new URL(fakeWebhookUrl).hostname) }
        : { to: 'relay' }
    },
  }
  const listeners = new Map<string, Set<(f: never) => void>>()
  let seq = state.lastSeq
  let failNext: { code: ErrorCodeT; message?: string; how?: 'not_sent' | 'no_answer' } | null = null
  /** The bug webhook address as the fake Mac keeps it; the app is only shown its host (stripDeviceHidden). */
  let fakeWebhookUrl: string | undefined
  let failNextApp: ErrorCodeT | null = null
  let failNextRecover: string | null = null
  let silenceRecover = false

  const iso = () => new Date(now()).toISOString()
  const set = (fn: (s: ClientState) => Partial<ClientState>) => store.setState((s) => ({ ...s, ...fn(s) }))
  const append = (m: MessageT) =>
    set((s) => ({
      messages: { ...s.messages, [m.thread_id]: [...(ownValue(s.messages, m.thread_id) ?? []), m] },
      lastSeq: m.seq ?? s.lastSeq,
    }))
  const emit = (type: string, fields: Record<string, unknown>) => {
    const frame = { v: 1, type, id: newUlid(), ts: iso(), ...fields }
    for (const l of listeners.get(type) ?? []) l(frame as never)
  }
  const fakeTrace = createFakeTrace({ macOnline: () => store.getState().presence.bridge_online })
  const fakeTerm = createFakeTerm({ emit, macOnline: () => store.getState().presence.bridge_online })
  const fakeBrowser = createFakeBrowser({ emit, macOnline: () => store.getState().presence.bridge_online })
  const alwaysTools = createFakeAlwaysTools({
    getConfig: () => store.getState().config,
    setConfig: (config) => set(() => ({ config })),
    addCard: (card) => {
      set((s) => ({ cards: [...s.cards, card] }))
      emit('card.create', { card })
    },
    iso,
  })

  const fakeSecret = createFakeSecretFor({ store, set, emit, iso, now })

  const owner = async (frame: Record<string, unknown>) => {
    const key = await keyPromise
    const signed = await signOwnerFrame(
      { v: 1, id: newUlid(), ts: iso(), ...frame, device_id: key.deviceId },
      key.privateKey,
    )
    sent.push(signed)
    return signed
  }

  // ---- HTTP API (in memory) ------------------------------------------------------------------------------------
  type Conn = RouteRes<'connectionGet'>
  const conns = new Map<string, Conn>()
  /** What each connection holds besides its row (plain settings and secret field names), as the relay keeps them. */
  const held = new Map<string, Set<string>>()
  const specFor = async (integration: string) => (await api.catalog()).find((s) => s.id === integration)
  const deliveries = new Map<string, RouteRes<'connectionDeliveries'>>()
  const findConn = (id: string): Conn => {
    const c = conns.get(id)
    if (!c) throw new TalosClientError('bad_frame', `no connection ${id}`)
    return c
  }
  const api: TalosApi = {
    async catalog() {
      return listSetupSpecs()
    },
    connections: {
      async list() {
        return [...conns.values()]
      },
      async create(body) {
        const checked = checkFields(await specFor(body.integration), body.fields ?? {}, true)
        if (!checked.ok) throw new HttpError(400, checked.error, { error: checked.error })
        const id = newConnectionId()
        const conn: Conn = {
          id,
          integration: body.integration,
          name: body.name,
          thread: body.thread ?? 'inbox',
          status: 'active',
          filters: body.filters ?? {},
          created_at: iso(),
          last_event_at: null,
          kept_24h: 0,
          received_24h: 0,
          ...(body.integration === 'slack' ? { identity: checked.extra.identity === 'bot' ? 'bot' : 'owner' } : {}),
        }
        conns.set(id, conn)
        held.set(id, new Set([...Object.keys(checked.extra), ...Object.keys(checked.secrets)]))
        deliveries.set(id, [])
        return {
          ...conn,
          hook_url: `https://relay.example.com/hook/${body.integration}/${id}`,
          secret: `whsec_${newUlid().toLowerCase()}`,
        }
      },
      async get(id) {
        return findConn(id)
      },
      async patch(id, body) {
        const next = { ...findConn(id), ...body } as Conn
        conns.set(id, next)
        return next
      },
      async delete(id) {
        findConn(id)
        conns.delete(id)
        held.delete(id)
        deliveries.delete(id)
      },
      async rotate(id) {
        findConn(id)
        return { secret: `whsec_${newUlid().toLowerCase()}` }
      },
      async test(id) {
        findConn(id)
        return { ok: true, detail: 'Fake connection: nothing to test.' }
      },
      async credentials(id, fields) {
        const c = findConn(id)
        const spec = await specFor(c.integration)
        const checked = checkFields(spec, fields, false)
        if (!checked.ok) return { ok: false, detail: checked.error }
        const have = new Set([...(held.get(id) ?? []), ...Object.keys(checked.extra), ...Object.keys(checked.secrets)])
        const missing = missingRequired(spec, have)
        if (missing) return { ok: false, detail: `${missing} is missing` }
        held.set(id, have)
        return { ok: true }
      },
      async deliveries(id) {
        findConn(id)
        return deliveries.get(id) ?? []
      },
    },
    async inbox(tab) {
      const s = store.getState()
      const items = s.inbox.filter((i) => (tab === 'priority' ? isPriority(i) : !isPriority(i)))
      return {
        items,
        counts: tabCounts(s.inbox),
        ...(s.inboxTruncated ? { truncated: true } : {}),
      }
    },
  }

  // ---- client --------------------------------------------------------------------------------------------------
  const schedules = createFakeSchedules({
    sign: owner,
    getSlice: () => store.getState().schedules,
    setSlice: (next) => set((s) => ({ schedules: { ...s.schedules, ...next } })),
    macOnline: () => store.getState().presence.bridge_online,
    addCard: (card) => {
      set((s) => ({ cards: [...s.cards, card] }))
      emit('card.create', { card })
    },
    emit,
    agentName: () => store.getState().config?.agent.name ?? 'Talos',
    now: iso,
  })

  // CC-C3: the fake Claude Code session. It answers session.control through the real checkSessionControl.
  const session = createFakeSession({
    now,
    emit,
    ...(opts.mod ? { initial: opts.mod } : {}),
    ...(opts.agents ? { agents: opts.agents } : {}),
    allowedModels: () => store.getState().config?.session_models ?? ['default', 'opus', 'sonnet', 'haiku'],
    say(threadId, text) {
      const row: MessageT = {
        id: newId('m'),
        thread_id: threadId,
        seq: ++seq,
        author: 'system',
        kind: 'text',
        text,
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: iso(),
      }
      append(row)
      emit('reply', { message: row })
    },
  })

  const client: FakeClient = {
    mcpSignIn: {
      async start() {
        return { ok: false, why: 'Sign-in is not part of the demo.' }
      },
      async complete() {
        return { ok: false, status: '', why: 'Sign-in is not part of the demo.' }
      },
    },
    store,
    session,
    async sendOwnerFrame(frame) {
      const signed = await owner(frame)
      if (frame.type === 'session.control') session.handle(signed as Record<string, unknown>)
      if (frame.type === 'plugin.add.request')
        queueMicrotask(() =>
          emit('plugin.add.result', {
            control_id: frame.control_id,
            ok: true,
            text: `Asked the owner to add ${frame.plugin}@${frame.marketplace}. Nothing was installed yet.`,
            at: iso(),
          }),
        )
      if (frame.type === 'agent.recover' && silenceRecover) silenceRecover = false
      else if (frame.type === 'agent.recover') {
        const failed = failNextRecover
        failNextRecover = null
        const text =
          failed ??
          (frame.action === 'restart'
            ? RECOVER_SENT_TEXT
            : frame.update_version
              ? MAC_UPDATE_TEXT.taken
              : `${frame.action === 'stop' ? 'Stopping' : 'Starting'} your main agent.`)
        queueMicrotask(() =>
          emit('agent.recover.result', { control_id: frame.control_id, ok: failed === null, text, at: iso() }),
        )
      }
    },
    async sendAppRequest(frame) {
      const code = failNextApp
      if (code) {
        failNextApp = null
        throw new TalosClientError(code, 'The relay refused the request.')
      }
      await owner(frame)
    },
    failNextAppRequestWith(code) {
      failNextApp = code
    },
    silenceNextRecover() {
      silenceRecover = true
    },
    failNextRecoverWith(text) {
      failNextRecover = text
    },
    sent,
    api,
    schedules,
    search: createFakeSearch({
      messages: () => store.getState().messages,
      macOnline: () => store.getState().presence.bridge_online,
    }),
    memory,
    folders: fakeFolders,
    files: fakeFiles,
    fakeFiles,
    agentsMd: fakeAgentsMd,
    fakeAgentsMd,
    mcpAdded: createFakeMcpAdded({ macOnline: () => store.getState().presence.bridge_online }),
    memoryFolders: createFakeMemoryFolders({ macOnline: () => store.getState().presence.bridge_online }),
    nyxRead: createFakeNyxRead({
      macOnline: () => store.getState().presence.bridge_online,
      nyxUrl: () => store.getState().config?.memory?.nyx_url,
    }),
    agentSignIn: createFakeAgentSignIn({ macOnline: () => store.getState().presence.bridge_online }),
    voiceLocal: fakeVoiceLocal,
    fakeVoiceLocal,
    bugs,
    bugReports,
    raisePermissionCard: alwaysTools.raise,
    term: fakeTerm,
    fakeTerm,
    trace: fakeTrace,
    fakeTrace,
    secret: fakeSecret,
    browser: fakeBrowser,
    fakeBrowser,
    fakeFolders,
    speak: createFakeSpeak({
      messages: () => store.getState().messages,
      macOnline: () => store.getState().presence.bridge_online,
      ...(opts.voice ? { voice: opts.voice } : {}),
    }),
    async publicJwk() {
      return (await keyPromise).publicJwk
    },
    failNextPatchWith(code, message, how) {
      failNext = { code, ...(message ? { message } : {}), ...(how ? { how } : {}) }
    },
    setConnection(state) {
      set(() => ({ connection: state }))
    },
    emit(type, fields) {
      if (type === 'workers.status') lastWorkers = (fields as unknown as { status: unknown }).status
      // `app.update` is the one frame the real client also keeps in the store (it is durable and replayed).
      if (type === 'app.update') {
        const f = fields as unknown as { view_id: string; state: 'superseded' | 'closed' | 'revoked'; reason?: string }
        set((s) => ({
          appStates: { ...s.appStates, [f.view_id]: { state: f.state, ...(f.reason ? { reason: f.reason } : {}) } },
        }))
      }
      emit(type, fields as Record<string, unknown>)
    },
    setMacOnline(online) {
      set((s) => ({ presence: { ...s.presence, bridge_online: online, last_seen: iso() } }))
    },
    onFrame(type, listener) {
      const set_ = listeners.get(type) ?? new Set()
      set_.add(listener as never)
      listeners.set(type, set_)
      // CC-C3: like the relay's `ready`, hand a new `ready` listener the last session state and inventory.
      if (type === 'ready') {
        session.startHeartbeat()
        queueMicrotask(() =>
          (listener as (f: unknown) => void)({
            v: 1,
            type: 'ready',
            id: newUlid(),
            ts: iso(),
            ...session.readyFields(),
            ...(lastWorkers ? { workers_status: lastWorkers } : {}), // kept for `ready`, like the relay does
          }),
        )
      }
      return () => void set_.delete(listener as never)
    },
    async discardMessage(id) {
      set((s) => {
        const { [id]: _, ...waitingFiles } = s.waitingFiles ?? {}
        return {
          waitingFiles,
          messages: Object.fromEntries(
            Object.entries(s.messages).map(([t, rows]) => [t, rows.filter((m) => m.id !== id)]),
          ),
        }
      })
    },
    async sendMessage({
      waitingFiles,
      threadId,
      text,
      attachments = [],
      refs,
      replyTo,
      shareContent,
      intent,
      runBlock,
      runWhere,
      requireLive,
      aboutCard,
    }): Promise<SendResult> {
      if (requireLive && (store.getState().connection !== 'online' || !store.getState().devicePinned))
        throw new NotSentError('mac_offline', "You're offline.")
      const clientMsgId = aboutCard ? askAgainMessageId(aboutCard) : newId('m')
      // the real client stamps the row's receipt when the relay acks it: a queued or held send has none yet
      const state = sendState()
      if (waitingFiles) set((s) => ({ waitingFiles: { ...s.waitingFiles, [clientMsgId]: waitingFiles } }))
      await owner({
        type: 'message',
        thread_id: threadId,
        client_msg_id: clientMsgId,
        text,
        attachments,
        ...(refs ? { refs } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(shareContent ? { share_content: shareContent } : {}),
        ...(intent ? { intent } : {}),
        ...(runBlock ? { run_block: runBlock } : {}),
        ...(runWhere ? { run_where: runWhere } : {}),
      })
      append({
        id: clientMsgId,
        thread_id: threadId,
        seq: ++seq,
        author: 'owner',
        kind: 'text',
        text,
        format: 'plain',
        attachments,
        ...(refs ? { refs } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(shareContent ? { share_content: shareContent } : {}),
        via: 'app',
        created_at: iso(),
        ...(state === 'sent' ? { receipt: 'sent' as const } : {}),
      })
      if (!waitingFiles && store.getState().presence.bridge_online) {
        setTimeout(() => {
          // "ask me ..." gets a question with answer buttons, so specs can drive tap-to-answer
          const asks = text.startsWith('ask me')
          const reply: MessageT = {
            id: newId('m'),
            thread_id: threadId,
            seq: ++seq,
            author: 'agent',
            kind: 'text',
            text: asks ? 'Shall I go on?' : `echo: ${text}`,
            ...(asks ? { choices: ['Yes', 'No'] } : {}),
            // a fenced block echoes back as markdown, so specs can get a real code block into the timeline
            format: text.includes('```') ? 'markdown' : 'plain',
            attachments: [],
            via: 'app',
            created_at: iso(),
          }
          append(reply)
          emit('reply', { message: reply })
        }, opts.replyDelayMs ?? 0)
      }
      return { clientMsgId, state }
    },
    async resolveCard(cardId: string, input: CardResolveInput) {
      // The real client's sendAndWait refuses before anything else when the socket is down or the device is not pinned.
      if (store.getState().connection !== 'online') throw new TalosClientError('internal', "You're offline.")
      if (!store.getState().devicePinned)
        throw new TalosClientError('device_not_pinned', 'Waiting for your Mac to confirm this device.')
      const card = store.getState().cards.find((c) => c.id === cardId)
      if (card?.state !== 'pending') throw new TalosClientError('card_not_pending')
      if (Date.parse(card.expires_at) <= now()) throw new TalosClientError('card_expired')
      const binding = bindingFrom(card)
      if (input.payloadHash !== payloadHash(binding))
        throw new TalosClientError('card_hash_mismatch', 'the hash does not match what the card renders')
      if (input.edited) {
        const check = checkEditAllowed(binding, input.edited)
        if (!check.ok) throw new TalosClientError(check.code, check.reason)
        const expected = payloadHash(applyCardEdits(binding, input.edited))
        if (input.editedHash !== expected)
          throw new TalosClientError('card_hash_mismatch', 'edited_hash does not match the edits')
      }
      alwaysTools.onTap(card, input)
      await owner({
        type: 'card.resolve',
        card_id: cardId,
        action: input.action,
        payload_hash: input.payloadHash,
        ...(input.edited ? { edited: input.edited } : {}),
        ...(input.editedHash ? { edited_hash: input.editedHash } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.choice !== undefined ? { choice: input.choice } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.answers ? { answers: input.answers } : {}),
        ...(input.always ? { always: true } : {}),
        ...(input.session ? { session: true, ...(input.sessionHash ? { session_hash: input.sessionHash } : {}) } : {}),
        ...(input.always && input.session && input.alwaysHash ? { always_hash: input.alwaysHash } : {}),
      })
      const at = iso()
      // Like the real Mac: a killed or revised card is finished at once (nothing runs, so no result follows); only an
      // approved one stays `resolved` for the agent to report on. Fake mode skips that wait and finishes it.
      const done = input.action === 'primary'
      const makesCode = done && makesLinkCode(card)
      const next: CardT = {
        ...card,
        state: 'done',
        resolution: {
          action: input.action,
          at,
          edited: Boolean(input.edited),
          payload_hash: input.payloadHash,
          ...(input.note ? { note: input.note } : {}),
        },
        ...(done ? { result: { ok: true, text: fakeDoneText(card, input.attachments?.length ?? 0), at } } : {}),
      }
      set((s) => ({ cards: s.cards.map((c) => (c.id === cardId ? next : c)) }))
      emit('card.update', {
        card_id: cardId,
        state: next.state,
        resolution: next.resolution,
        ...(next.result ? { result: next.result } : {}),
      })
      // like the real Mac: an approved `peer link` card's code goes to the tapping page ONCE, as a frame of its own (card-cli.ts)
      if (makesCode) emit('card.code', { ref: newUlid(), card_id: cardId, code: FAKE_LINK_CODE })
    },
    async patchConfig(patch) {
      const shown = store.getState().config
      if (!shown) throw new TalosClientError('config_conflict')
      // the Mac's config: what the app was shown, with the webhook address the relay kept back
      const { bug_webhook_host: _host, ...rest0 } = shown
      // like the bridge: with no switch written, no thread is on its own session (read so before the patch is merged)
      const cfg: AgentConfigT = clearUnswitchedSessions(
        fakeWebhookUrl ? { ...rest0, bug_webhook_url: fakeWebhookUrl } : rest0,
      )
      if (failNext) {
        const { code, message, how } = failNext
        failNext = null
        if (how === 'not_sent') throw new NotSentError(code, message)
        if (how === 'no_answer') throw new NoAnswerError(code, message)
        throw new TalosClientError(code, message)
      }
      const check = checkConfigPatch(patch)
      if (!check.ok)
        throw new TalosClientError(
          'config_field_forbidden',
          `field ${check.path || '(patch)'} cannot be changed from the app`,
        )
      // like the relay: a webhook address it would never call is refused before it is saved
      const hook = (patch as { bug_webhook_url?: unknown }).bug_webhook_url
      if (typeof hook === 'string' && !bugWebhookUrlOk(hook))
        throw new TalosClientError('config_field_forbidden', BUG_WEBHOOK_URL_RULE)
      // the bridge's per-thread patch semantics and patch-time rules (apps/bridge/src/config-file.ts)
      const effective = Array.isArray(patch.threads)
        ? { ...patch, threads: resolveThreadsPatch(cfg.threads, patch.threads) }
        : patch
      const merged = applyMergePatch(cfg, effective) as Record<string, unknown>
      // the bridge refuses junk it would WRITE, in words (config-file.ts: sessionFieldsIssue, then dedicatedPatchIssue)
      const fields = sessionFieldsIssue(merged)
      if (fields) throw new TalosClientError('thread_session_refused', fields)
      const parsed = AgentConfig.safeParse({ ...merged, rev: cfg.rev + 1 })
      if (!parsed.success) throw new TalosClientError('bad_frame', 'the patch produces an invalid config')
      const issue =
        threadPatchIssue(parsed.data) ??
        activeThreadsIssue(cfg, parsed.data) ??
        threadRemovalIssue(cfg, parsed.data) ??
        reusedThreadIssue(cfg, parsed.data)
      if (issue) throw new TalosClientError('bad_frame', issue)
      const project = projectIssue(cfg, parsed.data, { owner: true, macSupports: true })
      if (project) throw new TalosClientError('thread_session_refused', project)
      parsed.data = settleProjects(parsed.data)
      const nameIssue = newThreadNameIssue(cfg, parsed.data)
      if (nameIssue) throw new TalosClientError('bad_frame', nameIssue)
      const sessionIssue = dedicatedPatchIssue(cfg, parsed.data)
      if (sessionIssue) throw new TalosClientError('thread_session_refused', sessionIssue)
      // the fake Mac app always supports sub-threads, an own folder outside, and a shared one (workers.json subthreads_*)
      const subIssue = subThreadPatchIssue(cfg, parsed.data, {
        macSupports: true,
        ownFolder: true,
        sharedFolder: true,
        folderlessParent: true,
      })
      if (subIssue) throw new TalosClientError('bad_frame', subIssue)
      await owner({
        type: 'config.patch',
        base_rev: cfg.rev,
        patch,
      })
      // like the bridge: the first thread turned on writes the thread-sessions switch (writeSwitchOnFirstUse)
      const written = withDeletedThreads(cfg, clearUnswitchedSessions(writeSwitchOnFirstUse(cfg, parsed.data, patch)))
      written.deleted_threads ??= []
      // like the bridge: trust mode on is `true`, off is no key at all
      const { trust_mode: tm, ...rest } = written
      const saved: AgentConfigT = tm === true ? { ...rest, trust_mode: true } : rest
      // what the relay keeps from devices it keeps from the fake app too: the webhook address comes back as its host only
      fakeWebhookUrl = saved.bug_webhook_url
      const next = stripDeviceHidden(saved)
      set((s) => ({ config: next, threads: next.threads, unread: withoutDeleted(s.unread, next) }))
    },
    async updateInbox(eventId, patch) {
      set((s) => ({
        inbox: s.inbox.map(
          (i): InboxItemT =>
            i.id === eventId
              ? {
                  ...i,
                  ...(patch.state ? { state: patch.state } : {}),
                  ...(patch.snoozeUntil ? { snooze_until: patch.snoozeUntil } : {}),
                }
              : i,
        ),
      }))
    },
    markThreadUnread(threadId) {
      set((s) => ({ unread: quietUnread({ ...s.unread, [threadId]: Math.max(1, ownValue(s.unread, threadId) ?? 0) }) }))
      return true
    },
    markThreadRead(threadId, upToSeq, opts) {
      set((s) => ({
        unread: {
          ...s.unread,
          // what arrived while a menu was open stays unread, as with the real client
          [threadId]:
            opts?.unreadThen === undefined ? 0 : Math.max(0, (ownValue(s.unread, threadId) ?? 0) - opts.unreadThen),
        },
        ...(s.readUpto
          ? { readUpto: { ...s.readUpto, [threadId]: Math.max(ownValue(s.readUpto, threadId) ?? 0, upToSeq) } }
          : {}),
      }))
      return true
    },
    markThreadDone(threadId, since) {
      set((s) => endNeedsYou(s, threadId, since, Date.now()))
    },
    setThreadsAsleep(threadIds, asleep) {
      const at = iso()
      set((s) => ({
        threadUse: withSleep(s.threadUse ?? { since: at, used: {}, asleep: {} }, {
          thread_ids: threadIds,
          asleep,
          seq: Number.MAX_SAFE_INTEGER,
          at,
        }),
      }))
      return true
    },
    showThread: createThreadWindow(store, 200),
    async loadHistory() {
      return {
        hasMore: false,
        ...(store.getState().presence.bridge_online ? {} : { unavailable: 'mac_offline' as const }),
      }
    },
    previewUrl: (id) => previews.get(id),
    async uploadMedia(blob, meta): Promise<AttachmentRefT> {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      const media_id = newId('md')
      if (blob.type === 'image/png' && meta.name.startsWith('Part of ') && typeof URL.createObjectURL === 'function')
        previews.set(media_id, URL.createObjectURL(blob))
      return {
        media_id,
        kind: blob.type.startsWith('audio/') ? 'voice_note' : blob.type.startsWith('image/') ? 'image' : 'file',
        role: 'attachment',
        mime: blob.type || textTypeOfFile(meta.name, '') || 'application/octet-stream',
        name: meta.name,
        size: bytes.length,
        sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
        ...(meta.durationMs ? { duration_ms: meta.durationMs } : {}),
        ...(meta.waveform ? { waveform: meta.waveform } : {}),
      }
    },
    async signOwnerFrame(frame) {
      const key = await keyPromise
      return signOwnerFrame({ ...frame, device_id: key.deviceId }, key.privateKey)
    },
    reconnect() {},
    close() {
      for (const url of previews.values()) URL.revokeObjectURL(url)
      previews.clear()
      session.dispose()
    },
  }
  return client
}
