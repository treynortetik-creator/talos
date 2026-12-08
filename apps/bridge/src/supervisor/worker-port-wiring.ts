// The thread-session lifecycle's port for this machine (Linux, WSL): its panes are tmux sessions, its plan is the supervisor's planner,
// its notices are system rows signed in this process. cli.ts hands over the pieces it already has; the lifecycle takes them in five
// groups (protocol WorkerPort).
import type { JwkP256T, MainLaunchConfig, WorkerPort } from '@talos-app/protocol'
import { machineName } from '../owner-words.ts'
import { ownerHost } from '../platform.ts'
import { postSystemRow } from '../system-post.ts'
import { postOutcome } from '../worker-lifecycle/index.ts'
import { buildLaunchEnv, processEnv } from './launch-env.ts'
import type { LoginEnvCache } from './login-env.ts'
import type { MainSupervisor } from './main.ts'
import { NoPaneHost } from './no-pane-host.ts'
import { supervisorPlan } from './plan-wiring.ts'
import { paneIsLaunch } from './proc-reap.ts'
import type { SignInCardState } from './signin-desk.ts'
import { type AgentEntry, interactiveEntry } from './takeover.ts'
import { TmuxPtyHost } from './tmux-host.ts'
import type { workerConfigReaders } from './worker-config.ts'
import { MAIN_ENV_UNKNOWN } from './workers-wiring.ts'

export type WorkerPortPieces = {
  home: string
  userHome: string
  /** The tmux binary, its conf and (when the supervisor has one) its socket. */
  tmux: null | {
    bin: string
    conf: string
    socket: string | undefined
    launchDir: string
    identity: ConstructorParameters<typeof TmuxPtyHost>[0]['identity']
  }
  /** What a pane start says when `tmux` is null on Linux (NO_TMUX_LINE); none on a Mac, whose panes are the app's. */
  noTmuxLine?: string
  main: Pick<MainSupervisor, 'status' | 'signedOut' | 'launchEnv'>
  launchCfg: () => MainLaunchConfig | null
  workersEnabled: () => boolean
  configReaders: ReturnType<typeof workerConfigReaders>
  fencedFolders: Parameters<typeof supervisorPlan>[0]['fencedFolders']
  loginEnv: LoginEnvCache
  /** The tray's sign-in added to an environment (oauth-token.ts). */
  withToken: (env: Record<string, string>) => Record<string, string>
  resolveOnPath: (program: string, env: Record<string, string>) => string | null
  claudeDirOf: Parameters<typeof supervisorPlan>[0]['claudeDirOf']
  sessionSaved: (agentDir: string, sessionId: string, claudeDir: string) => boolean
  /** Claude Code's transcript of a session in a config folder, or null. */
  findTranscript: (agentDir: string, sessionId: string, claudeDir: string) => string | null
  newSessionId: () => string
  /** `claude agents --json` with this environment; null when it cannot be read (cli.ts). Tells which conversation a pane runs. */
  listAgents?: (env: Record<string, string>) => Promise<AgentEntry[] | null>
  updateGovernor: () => string | null
  releaseId: () => string
  signInCard: () => SignInCardState
  pinnedKey: (deviceId: string) => JwkP256T | undefined
  /** The lifecycle may run only while this process holds the supervisor's lock. */
  holdsLock: () => boolean
  /** The SDK runner beside the lifecycle (sdk-wiring.ts): a switch of runtime waits for the side that has the thread. */
  sdk?: WorkerPort['sdk']
  audit: (event: string, fields?: Record<string, string>) => void
}

export function workerPortFor(a: WorkerPortPieces): WorkerPort {
  const { home, userHome } = a
  return {
    panes: {
      // a Mac with no tmux: its panes are the app's, so the host refuses (no-pane-host.ts)
      hostFor: (id) => {
        const t = a.tmux
        return t
          ? new TmuxPtyHost({
              tmux: t.bin,
              configPath: t.conf,
              session: `t-${id}`,
              ...(t.socket ? { socket: t.socket } : {}),
              identity: t.identity,
              launchDir: t.launchDir,
            })
          : new NoPaneHost(a.noTmuxLine)
      },
      processes: { launchedHere: (pid, nonce) => paneIsLaunch(pid, nonce) },
    },
    config: {
      ...a.configReaders,
      mainSignedIn: () => a.main.status().phase === 'running' && !a.main.signedOut(),
      agentDir: () => a.launchCfg()?.agentDir ?? null,
      // restart-on-update (update-restart.ts): the governor a live bridge reports, and the release this runs
      updateGovernor: a.updateGovernor,
      releaseId: a.releaseId,
      mainPanePid: () => a.main.status().panePid ?? 0,
      supervisorPid: process.pid,
      workersOn: a.workersEnabled,
    },
    launch: {
      plan: supervisorPlan({
        home,
        userHome,
        launchCfg: a.launchCfg,
        fencedFolders: a.fencedFolders,
        mainEnv: () => {
          const started = a.main.launchEnv()
          return started === null ? null : started.known ? started.env : MAIN_ENV_UNKNOWN
        },
        claudeDirOf: a.claudeDirOf,
        resolveOnPath: a.resolveOnPath,
        audit: a.audit,
      }),
      // a thread session's environment as the Mac builds it: the login shell's, with the settings' `env` on top
      loginEnv: {
        refreshIfDue: () => a.loginEnv.refreshIfDue(),
        current: () => {
          const e = a.loginEnv.current()
          return e ? a.withToken(buildLaunchEnv(e, a.launchCfg()?.env ?? {})) : null
        },
      },
      sessionSaved: (cwd, id, env) => a.sessionSaved(cwd, id, a.claudeDirOf(env, userHome)),
      transcriptPath: (cwd, id, env) => a.findTranscript(cwd, id, a.claudeDirOf(env, userHome)),
      newSessionId: a.newSessionId,
      ...(a.listAgents
        ? {
            liveSessionId: async (pid: number, env: Record<string, string>) =>
              interactiveEntry((await a.listAgents?.(env)) ?? [], pid)?.sessionId ?? null,
          }
        : {}),
    },
    platform: {
      home,
      signInCard: a.signInCard,
      monoS: () => performance.now() / 1000,
      mayRun: a.holdsLock,
      where: (id) => ({
        attach: `talos-app supervise attach ${id}`,
        restart: `talos-app supervise restart-thread ${id}`,
        machine: machineName(),
        ...(ownerHost() === 'windows' ? { windows: true } : {}),
      }),
      // a tap's proof is checked against the bridge's own paired devices (read fresh when the file changes)
      pinnedKey: a.pinnedKey,
    },
    // a worker's notice is a system row signed in this process, never `talos-app post` (an agent can run that)
    post: (thread, text) => postOutcome(() => postSystemRow({ ...processEnv(), TALOS_APP_HOME: home }, thread, text)),
    ...(a.sdk ? { sdk: a.sdk } : {}),
    audit: a.audit,
  }
}
