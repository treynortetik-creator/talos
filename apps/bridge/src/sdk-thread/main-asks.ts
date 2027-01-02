// Main's asks on the SDK (#236): the same `canUseTool`, `onUserDialog` and `onElicitation` a thread's query gets (can-use-tool.ts,
// ask-wire.ts), with the thread id of Main, and the owner-card sink told that its lines are Main's (they name no thread; the hub proves
// them as Main's, hub/server.ts `proveSdkMain`). Nothing is ported twice: this only wires the thread helpers to MainSdkHost.
// No turn running is a deny, except for a background helper that still runs (can-use-tool.ts). The SDK's abort signal, a stop and a child
// that left withdraw the card; so does the end of a turn, unless it is such a helper's.
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { removeFile } from '../fsutil.ts'
import { processStartTime } from '../proc-identity.ts'
import { workerDir } from '../worker/files.ts'
import { PROJECT_CHECK_FILE, sessionSettingsFolders } from '../worker/project-settings.ts'
import { askCallbacks } from './ask-wire.ts'
import { createToolAsks, type ToolAskSink, type ToolAsks } from './can-use-tool.ts'
import {
  clearMainLive,
  MAIN_ASK_KEY,
  readMainLive,
  startMainLive,
  writeMainAskCheck,
  writeMainLive,
} from './main-ask-proof.ts'
import { askRuleSettings } from './no-card.ts'
import { changedFrom, outsideModeLine } from './outside-mode.ts'
import { createOwnerCardSink, type OwnerCardDeps } from './owner-card.ts'
import type { SdkMessage } from './port.ts'

/** The thread id Main's asks carry (the trace's own name for Main, D5 of the plan). It is never sent to the hub. */
export const MAIN_ASK_THREAD = 'main'

/** Present: Main's asks become the owner's cards through the live bridge's hub socket. Absent: every ask is denied at once. */
export type MainAskCards = Pick<OwnerCardDeps, 'connect' | 'remote'>

export class MainAsks {
  readonly asks: ToolAsks
  private sink: ToolAskSink | undefined
  private cwd = ''
  private home = ''
  /** Main's own `--settings`: a file or its text. */
  private settings: string | undefined
  /** The permission mode Main runs in now: the start's own, then what the CLI says (init, status) and what an accepted "allow for the session" set. */
  private mode: string | undefined
  constructor(
    private readonly cards: MainAskCards | undefined,
    hasTurn: () => boolean,
    private readonly audit: (event: string, fields?: Record<string, string>) => void,
    helperRuns?: (agentId: string) => boolean,
    /** A call is put to the owner. */
    asked?: (toolUseID: string) => void,
    /** A call went through without a card (no-card.ts). */
    passed?: (toolUseID: string, tool: string, why: string) => void,
    /** Talos is leaving: an ask waits without a card, which would close a moment later. The next start asks again. */
    leaving?: () => boolean,
  ) {
    // the sink is built at each start (the bridge's home is known then); an ask before one reads as nobody there
    const delegate: ToolAskSink = {
      ask: (a) => {
        if (!this.sink) throw new Error('no card sink')
        asked?.(a.toolUseID)
        if (!leaving?.()) this.sink.ask(a)
      },
      withdrawn: (t, id, end) => this.sink?.withdrawn(t, id, end),
      passed: (t, id, tool, why) => {
        passed?.(id, tool, why)
        this.sink?.passed?.(t, id, tool, why)
      },
    }
    const self = this
    this.asks = createToolAsks(cards ? delegate : undefined, MAIN_ASK_THREAD, hasTurn, {
      cwd: () => this.cwd,
      mode: () => this.mode,
      ...(helperRuns ? { helperRuns } : {}),
      noCard: { main: () => this.mode, settings: () => askRuleSettings(this.settings, this.cwd), closed: () => [] },
      setMode: (m) => this.setMode(m, false),
      get talosHome() {
        return self.home
      },
    })
  }

  /**
   * One Main start: a new nonce for the hub's proof, the settings record it checks at every ask, and the card sink for this start's
   * bridge home. The record is left out when the folders cannot be read, so the hub refuses (never skips) the check.
   */
  prepare(bridgeHome: string, agentDir: string, sources: readonly string[], mode?: string, settings?: string): void {
    this.cwd = agentDir
    this.settings = settings
    this.mode = mode
    delete this.plan.before
    this.home = bridgeHome
    if (!this.cards) return
    startMainLive(bridgeHome, mode)
    const folders = sessionSettingsFolders(agentDir, agentDir)
    if ('folders' in folders)
      writeMainAskCheck(bridgeHome, { v: 1, folders: folders.folders, sources: [...sources].sort().join(',') || null })
    else {
      // the last start's record must not stand in for this start's: with none, the hub refuses and tells the owner
      removeFile(join(workerDir(bridgeHome, MAIN_ASK_KEY), PROJECT_CHECK_FILE))
      this.audit('main_ask_check_missing')
    }
    this.sink = createOwnerCardSink({
      sockPath: join(bridgeHome, 'run', 'hub.sock'),
      main: true,
      nonce: () => readMainLive(bridgeHome)?.nonce ?? null,
      asks: () => this.asks,
      audit: this.audit,
      ...this.cards,
    })
  }

  /** The three callbacks for the query of one start; `live` says whether that start's child is still Main's. */
  callbacks(
    live: () => boolean,
  ): Pick<Options, 'canUseTool' | 'onUserDialog' | 'onElicitation' | 'supportedDialogKinds'> {
    return askCallbacks(this.asks, live, (e, f) => this.audit(e, f), MAIN_ASK_THREAD)
  }

  /** The SDK child is spawned: the live record names its pid (the hook note holds a hook's claude against it). */
  setChild(pid: number): void {
    const live = this.cards ? readMainLive(this.home) : undefined
    if (live) {
      const start = processStartTime(pid)
      const { mode } = live
      writeMainLive(this.home, {
        v: 1,
        nonce: live.nonce,
        child: pid,
        ...(start ? { start } : {}),
        ...(mode ? { mode } : {}),
      })
    }
  }

  /** Main stopped or left: the record goes, so nothing proves an ask or a hook for a host that is not running. */
  clear(): void {
    if (this.cards && this.home) clearMainLive(this.home)
  }

  get permissionMode(): string | undefined {
    return this.mode
  }

  private readonly plan: { before?: string } = {}
  /** A system init or status message. `tell`: no change of Talos's own is under way, so another mode in a status came from outside. */
  reported(m: SdkMessage, tell: false | ((line: string) => void)): void {
    const mode = (m as { permissionMode?: unknown }).permissionMode
    const now = m.subtype === 'status' && typeof mode === 'string' && mode !== '' ? mode : undefined
    const from = now && changedFrom(this.plan, this.mode, now)
    this.setMode(mode)
    const line = now && from && tell ? outsideModeLine(now, true) : undefined
    if (line && tell) tell(line)
  }

  /** The mode the CLI reports (a system init or status message carries `permissionMode`) or an accepted ask set. Anything else is ignored. */
  setMode(mode: unknown, confirmed = true): void {
    if (mode === undefined) return // a status update can concern something else
    const reportedMode = typeof mode === 'string' && mode !== '' ? mode : undefined
    if (reportedMode) this.mode = reportedMode
    const live = this.cards && this.home ? readMainLive(this.home) : undefined
    if (live?.child) {
      const { reportedMode: previous, mode: was, ...identity } = live
      const next = confirmed ? reportedMode : undefined
      if (previous !== next || was !== this.mode)
        writeMainLive(this.home, {
          ...identity,
          ...(next ? { reportedMode: next } : {}),
          ...(this.mode ? { mode: this.mode } : {}),
        })
    }
  }

  /** The owner's Stop of what runs in the background: `stop` runs, then every card goes, a helper's too. */
  stop<T>(stop: () => T): T {
    const out = stop()
    this.asks.withdrawAll()
    return out
  }
}
