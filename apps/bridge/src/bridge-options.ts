// Test seams and wiring options for the Bridge. Moved out of bridge.ts unchanged; bridge.ts re-exports the type.
import type { AppServiceDeps } from './apps/service.ts'
import type { Clock } from './clock.ts'
import type { BridgeEnv } from './config.ts'
import type { InboundOptions } from './inbound.ts'
import type { Logger } from './log.ts'
import type { FetchFn } from './relay-http.ts'
import type { SpeakOptions } from './speak/service.ts'

export type BridgeOptions = {
  /** The host keeps this bridge and its relay connection alive when Main stops. Main’s MCP server uses the default, false. */
  independentOfMain?: boolean
  env: BridgeEnv
  clock?: Clock
  fetchFn?: FetchFn
  random?: () => number
  inbound?: InboundOptions
  /** Pass `true` to force headless regardless of env.live (CLI uses it). */
  headless?: boolean
  /**
   * Headless, and this process never loads bridge.key (R0754): what it sends goes to the live bridge over hub.sock, which signs it
   * (cli-link.ts `BridgeTransport`). `talos-app post` and `codex` use it; with no live bridge a send says so and sends nothing.
   * Without it a headless process signs with the key itself: only `schedules notify` (Chronos runs it, not an agent) still does.
   */
  keyless?: boolean
  logger?: Logger
  /** This process's instance id (the pid file's); Chronos stores it in every session claim (N11). Default: random. */
  instance?: string
  /** TEST BUILDS: Chronos's clock (CHRONOS_NOW), e.g. the injected clock's now(). Production uses TALOS_APP_CHRONOS_NOW only in tests. */
  chronosNow?: () => string | undefined
  /** Default true. The capture step turns fs.watch off so its output is deterministic. */
  scheduleWatch?: boolean
  /** Default true. Test seam: false opens no fs.watch on home and its two sign-in folders (the 10 s poll still runs); a macOS watch costs a second or so to close. */
  homeWatch?: boolean
  /** Test seam: opens the scheduler's file watches (default a real fs.watch); a test fires the change itself. */
  scheduleWatchFn?: (path: string, onChange: () => void) => { close(): void }
  /** MCP apps test seam: Keychain runner, direct connector, switch, tick. Production passes nothing. */
  apps?: Partial<AppServiceDeps>
  /** Terminal view test seams: where a pane comes from, or no service at all. Production passes nothing. */
  term?: import('./term/wiring.ts').TermWiringOptions
  /** Browser panel test seam: a keeper of the test's own. Production passes nothing (browser/wiring.ts decides). */
  browser?: import('./browser/wiring.ts').BrowserWiringOptions
  /** Linked agents test seam: the key store, the fetch to the other inbox and the clock of the sender loop. Production passes nothing. */
  peers?: import('./peer/service.ts').PeerServiceOptions
  /** Slack bot tokens (slack-bots.ts): where Slack is called and which secret store keeps the tokens; tests inject both. */
  slack?: {
    fetch?: import('./relay-http.ts').FetchFn
    store?: () => Promise<import('@talos-app/protocol').SecretStore>
  }
  /** Tests: swap the read-aloud synthesis or its timing. */
  speak?: SpeakOptions
  /** Tests: stand in for a computer that is not a Mac (no macOS voice to fall back on), or point at another renderer. */
  voice?: import('./voice/install.ts').VoiceOptions
  /** Signing in to another agent (src/other-agents/signin.ts): tests give a program of their own and a page that opens nowhere. */
  agentSignIn?: Partial<import('./other-agents/signin.ts').AgentSignInDeps>
  /** Tests: the folders the picker may list (a temp home). Production passes nothing: the owner's real home. */
  folders?: Partial<import('./folders/service.ts').FolderDeps>
  /** The tests' stand-ins for the Files pane's folder rule, refused roots and limits. */
  files?: Partial<import('./files/service.ts').FilesDeps>
  /** The AGENTS.md editor's deps over the live ones (tests: a thread's own folder without a config and agent folder). */
  agentsMd?: Partial<import('./files/agents-md.ts').AgentsMdDeps>
  /** A test's own Claude home and environment for the added-tools service (src/mcp-added/service.ts); the live bridge uses the real ones. */
  mcpAdded?: Partial<import('./mcp-added/service.ts').McpAddedDeps>
  /** The upload service's deps over the live ones (tests: a fake fetch of the media). */
  filesPut?: Partial<import('./files/put.ts').FilesPutDeps>
  /** Test seam (O6): the relay-silence watch's tick, threshold, fetch and clock. Production passes nothing. */
  relaySilence?: { tickMs?: number; silenceMs?: number; fetchFn?: typeof fetch; clock?: Clock }
  /** Test seam: the event-loop watch's readings and timer. Production passes nothing. */
  loopWatch?: import('@talos-app/protocol/event-loop-stall').LoopWatchSeams
  /** Test seam: how long discovery waits for `chronos api version` (ms). */
  discoveryTimeoutMs?: number
  /** Test seams for the heartbeat runner (wake, work gate, time scale, crash hooks, the `gh` path). Production passes nothing. */
  heartbeat?: import('./heartbeat/runner.ts').HeartbeatSeams
  /** Test seam: wraps the scheduler adapter the service discovered. */
  wrapSchedulerAdapter?: (
    a: import('./schedules/adapter.ts').SchedulerAdapter,
  ) => import('./schedules/adapter.ts').SchedulerAdapter
  /** Test seam: the shared-files poll interval in ms (default 10 s). */
  pollMs?: number
  /** Test seam: main's agent folder, also for the first-device setup check (production reads TALOS_AGENT_DIR). */
  agentDir?: string | undefined
  /**
   * Test seam: awaited inside stop(), after the work that was already under way settled and before the relay socket is closed
   * (a hub that is slow to close, a disk that does not answer). A test holds it open to keep a bridge "stopping" for as long as
   * it likes. Production passes nothing.
   */
  stopDelay?: () => Promise<void>
  /** The server said that another Mac took this one's place, about the key this bridge uses now (moved-away.ts). Said again at each redial. */
  onMovedAway?: (m: import('./relay-client.ts').Moved) => void
  /** Called once per process, the first time the relay says `ready`: this start is healthy (server.ts records the version for `talos-app rollback`). */
  onHealthyStart?: () => void
}
