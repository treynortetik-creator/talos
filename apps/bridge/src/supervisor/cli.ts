// `talos-app supervise`: the Linux (and WSL) supervisor's command. Runs Main under tmux and keeps it running (main.ts), with its
// settings in <TALOS_APP_HOME>/supervisor.json, its status in supervisor-status.json and its log in supervisor.log.
//   talos-app supervise            run in the foreground (what the LaunchAgent runs)
//   talos-app supervise status     print the last status
//   talos-app supervise launchd    install, inspect or remove the Mac LaunchAgent that runs it
//   talos-app supervise stop       ask the running supervisor to stop Main (it stays stopped, across reboots, until `start`)
//   talos-app supervise start      ask it to start Main again (--anyway: past another session holding the channels, once)
// One supervisor per Talos home: supervisor.lock holds the pid and start token of the one that runs.

import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { MAIN_TMUX_SESSION, ThreadId, TMUX_SOCKET, type WorkerPort } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { resolveOnPath } from '../claude-path.ts'
import type { CliIO } from '../cli-main.ts'
import type { BridgeEnv } from '../config.ts'
import { DeviceStore } from '../devices.ts'
import { isDirectory } from '../fsutil.ts'
import { MOVED_AWAY_LINE, movedAway } from '../moved-away.ts'
import { findTranscript } from '../session-transcript.ts'
import { bridgeLiveness, readStatusFile } from '../status-file.ts'
import { writeControl } from '../worker/files.ts'
import { connectOnce } from './api-reach.ts'
import { CONTROL_WORDS, queueControl, stoppedAfter } from './control-file.ts'
import { holdsLock, lockHeldAtStart, lockHolder, lockWatch, releaseLock, SUPERVISOR_FILES } from './lock.ts'
import { ENV_MARKER, LoginEnvCache, loginShellEnvAsync, parseLoginEnv } from './login-env.ts'

export { parseLoginEnv, resolveOnPath, testSocket }

import { isSessionId } from './session-id.ts'

export { isSessionId }

import { NO_PANES_FILE } from '../sdk-thread/terminal-flip.ts'
import { readSmallFile } from '../small-file.ts'
import { BRIDGE_COMMIT } from '../version.ts'
import {
  createWorkerLifecycle,
  logWorkerEvents,
  type WorkerLifecycle,
  type WorkerSnapshot,
} from '../worker-lifecycle/index.ts'
import { handOffConversationSeen, handOffSessionId } from './desktop-session-handoff.ts'
import { firstStartWiring } from './first-start-wiring.ts'
import { takeLockRecorded } from './helper-record.ts'
import { buildLaunchEnv, dropTokenEnv, processEnv } from './launch-env.ts'
import { isMacAppHome, readSupervisorConfig } from './main-config.ts'
import { macMainWiring } from './main-mac-wiring.ts'
import { mainPaneHost } from './main-pane-host.ts'
import { MainRuntime } from './main-runtime.ts'
import { MainSignInNeed } from './main-sign-in-need.ts'
import type { MainStateExtras } from './main-state.ts'
import { NO_TMUX_LINE } from './no-pane-host.ts'
import { ownerTeller, viewCommand } from './notices.ts'
import { systemIdentity } from './proc.ts'
import { restartActorWiring, watchPhoneRestarts } from './restart-wiring.ts'
import { startSupervisorSdk, superviseHost } from './sdk-mac-host.ts'
import { closedForSignIn, makeSdkLink, openLedger, realClock, restartAfterSignIn } from './sdk-wiring.ts'
import { auditInvoked, auditTo, refusedMoved, refusedSecond, refusedSettings } from './second-owner.ts'
import type { SignInDriver } from './signin.ts'
import { SignInDesk } from './signin-desk.ts'
import { mainSignInLook, signInDriverFor } from './signin-wiring.ts'
import { quitInOrder, startInOrder } from './supervise-order.ts'
import { checkTakeover, listClaudeAgents, procOf, readBotPid, readBridgePid } from './takeover.ts'
import { testSocket } from './tmux-commands.ts'
import { TmuxPtyHost } from './tmux-host.ts'
import { gatedWake, noOverlap, watchWakes } from './wake-watch.ts'
import { threadFolderReader, workerConfigReaders } from './worker-config.ts'
import { kitVendor, releaseHook } from './worker-hook.ts'
import { workerPortFor } from './worker-port-wiring.ts'
import { dedicatedThreads, MAIN_ENV_UNKNOWN } from './workers-wiring.ts'

export { holdsLock, lockHolder, releaseLock, SUPERVISOR_FILES, takeLock } from './lock.ts'

/** The Mac's bundled tmux.conf (apps/desktop/Resources/tmux.conf), byte for byte; a test keeps the two the same. */
export const TMUX_CONF = `# Used only by Talos: tmux -L talos -f <this file>. The owner's ~/.tmux.conf is never read.
# A dead agent pane stays on screen so the supervisor can read its exit status and last screen.
set -g remain-on-exit on
set -g status off
set -g history-limit 50000
set -g default-terminal "xterm-256color"
set -g mouse on
# The supervised session is a viewer, not a workspace (D1-REVIEW finding 1): no prefix key, so no split, new window,
# kill or respawn from the keyboard, and no right-click menus. Mouse stays on for scrolling and selection.
set -g prefix None
set -g prefix2 None
unbind-key -a -T prefix
# -q: a tmux that does not know a key name (3.4, Ubuntu 24.04's and the Windows PC's, has no MouseDown3Empty or
# MouseDown1Control9) skips it silently. Without it the error is kept and shown to the first client that attaches, in a view
# that takes the keys, so the owner's answer would go into it (Titan, 2026-11-14).
unbind-key -qn MouseDown3Pane
unbind-key -qn M-MouseDown3Pane
unbind-key -qn MouseDown3Status
unbind-key -qn M-MouseDown3Status
unbind-key -qn MouseDown3StatusLeft
unbind-key -qn M-MouseDown3StatusLeft
unbind-key -qn MouseDown3Empty
unbind-key -qn M-MouseDown3Empty
unbind-key -qn MouseDown1Control9
# The root table (tmux 3.8 ships structural mouse bindings: Ctrl-drag adds a pane with a shell, middle click pastes a Return,
# Alt-drag moves panes). Clear it, then give back only what a viewer needs: click to focus, wheel and drag to scroll and
# select. A tmux upgrade can't add a root binding that way.
unbind-key -a -T root
bind-key -T root MouseDown1Pane select-pane -t = \\; send-keys -M
bind-key -T root MouseDrag1Pane if-shell -F "#{||:#{pane_in_mode},#{mouse_any_flag}}" "send-keys -M" "copy-mode -M"
bind-key -T root WheelUpPane if-shell -F "#{||:#{pane_in_mode},#{mouse_any_flag}}" "send-keys -M" "copy-mode -e"
bind-key -T root WheelDownPane select-pane -t = \\; send-keys -M
`

// ---- settings ---------------------------------------------------------------------------------------------------------------

export { readSupervisorConfig } from './main-config.ts'

/** The last session ids kept (the Mac keeps 5). */
const PREVIOUS_IDS_KEPT = 5

function handOff(home: string, write: () => void): void {
  try {
    write()
  } catch (err) {
    auditTo(join(home, SUPERVISOR_FILES.log))('session_handoff_write_failed', {
      error: String((err as Error)?.message ?? err),
    })
  }
}

/** Records a new session id (the old one, if any, joins previous_ids), keeping every other field as the owner wrote it. */
export function saveSessionId(home: string, id: string, userHome?: string): void {
  // the Mac app's own home: leave the id for the app too (read before supervisor.json changes); a failed hand-off is audited and
  // supervisor.json is still written
  if (userHome !== undefined) handOff(home, () => handOffSessionId(home, userHome, id))
  const path = join(home, SUPERVISOR_FILES.config)
  const o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const s = (o.session ?? {}) as { id?: string; previous_ids?: string[] }
  const previous = [...(s.previous_ids ?? []), ...(s.id && s.id !== id ? [s.id] : [])].slice(-PREVIOUS_IDS_KEPT)
  // a new id has had no conversation yet (the old name goes)
  o.session = { id, previous_ids: previous, conversation_seen: false }
  writePrivate(path, `${JSON.stringify(o, null, 2)}\n`)
}

/**
 * Records the model or effort the owner set from the phone (`main_flags` in supervisor.json), keeping every other field as written. The
 * owner's `args` are never touched: the file's `args` key decides whether the Mac's permission mode carries over (main-config.ts).
 * `default` (model) and `auto` (effort) are stored as such: they mean "leave the flag out".
 */
export function saveMainFlag(home: string, flag: '--model' | '--effort', value: string): void {
  const path = join(home, SUPERVISOR_FILES.config)
  const o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const was = o.main_flags
  const flags = was && typeof was === 'object' && !Array.isArray(was) ? (was as Record<string, unknown>) : {}
  o.main_flags = { ...flags, [flag === '--model' ? 'model' : 'effort']: value }
  writePrivate(path, `${JSON.stringify(o, null, 2)}\n`)
}

/** Records that the session `id` has had a conversation, only while it is still the configured one; every other field as written. */
export function markConversationSeen(home: string, id: string, userHome?: string): void {
  if (userHome !== undefined) handOff(home, () => handOffConversationSeen(home, userHome, id))
  const path = join(home, SUPERVISOR_FILES.config)
  const o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const s = (o.session ?? {}) as { id?: string; conversation_seen?: boolean; had_turn?: boolean }
  if (s.id !== id || s.conversation_seen === true) return
  const { had_turn: _old, ...rest } = s
  o.session = { ...rest, conversation_seen: true }
  writePrivate(path, `${JSON.stringify(o, null, 2)}\n`)
}

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, path)
}

// ---- the owner's environment --------------------------------------------------------------------------------------------------

/**
 * The owner's login environment, as the Mac reads it: an interactive login shell (so .bashrc/.zshrc, where installers put
 * their PATH lines, are read too) prints a marker and then `env -0`; only what follows the marker counts, so a profile that
 * prints a greeting cannot glue it onto a variable. Null when the shell is missing, fails or takes over 5 s; the caller then
 * uses its own environment.
 */
export function loginShellEnv(
  shell = process.env.SHELL || '/bin/bash',
  env: Record<string, string> = processEnv(),
): Record<string, string> | null {
  let r: ReturnType<typeof Bun.spawnSync>
  try {
    r = Bun.spawnSync([shell, '-l', '-i', '-c', `printf '%s\\0' ${ENV_MARKER}; env -0`], {
      env,
      // its own session, no controlling terminal: from a terminal's background process group an interactive shell would be
      // stopped by job control (SIGTTIN/SIGTTOU), and this whole process with it (see loginShellEnvAsync)
      detached: true,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: 5_000,
    })
  } catch {
    return null
  }
  if (r.exitCode !== 0) return null
  return parseLoginEnv(r.stdout?.toString() ?? '')
}

/**
 * Why the talos-app MCP server did not start, from Claude Code's own log for this folder. On Linux it keeps it under
 * `$XDG_CACHE_HOME/claude-cli-nodejs/<folder, every non-alphanumeric as "-">/mcp-logs-talos-app/*.jsonl` (the Mac's is under
 * ~/Library/Caches), one JSON object per line with `error` or `debug` text. The newest log's newest error wins over its debug
 * lines; with no error, its newest debug line; nothing readable is null. At most 300 characters.
 */
export function mcpLogReason(agentDir: string, cacheHome: string): string | null {
  // Claude Code names the folder after its own working folder, which on Linux is the physical path (links resolved)
  let real = agentDir
  try {
    real = realpathSync(agentDir)
  } catch {
    // gone: the name as given
  }
  for (const d of new Set([real, agentDir])) {
    const found = mcpLogReasonIn(
      join(cacheHome, 'claude-cli-nodejs', d.replace(/[^A-Za-z0-9]/g, '-'), 'mcp-logs-talos-app'),
    )
    if (found !== undefined) return found
  }
  return null
}

/** undefined when the folder has no log; null when it has logs but nothing readable in them. */
function mcpLogReasonIn(dir: string): string | null | undefined {
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith('.jsonl'))
      .sort()
      .reverse()
  } catch {
    return undefined
  }
  if (names.length === 0) return undefined
  for (const name of names) {
    let lines: string[]
    try {
      lines = readFileSync(join(dir, name), 'utf8').split('\n').reverse()
    } catch {
      continue
    }
    let debug: string | null = null
    for (const line of lines) {
      let o: unknown
      try {
        o = JSON.parse(line)
      } catch {
        continue
      }
      const rec = (o ?? {}) as { error?: unknown; debug?: unknown }
      if (typeof rec.error === 'string' && rec.error) return rec.error.slice(0, 300)
      if (debug === null && typeof rec.debug === 'string' && rec.debug) debug = rec.debug.slice(0, 300)
    }
    if (debug !== null) return debug
  }
  return null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export { findTranscript } from '../session-transcript.ts'
export { mainClaudeDir }

/** Saved: a transcript exists anywhere. An id that is not a UUID is never looked up and counts as saved (it is resumed). */
export function sessionSaved(agentDir: string, sessionId: string, claudeDir: string): boolean {
  if (!UUID.test(sessionId)) return true
  return findTranscript(agentDir, sessionId, claudeDir) !== null
}

/** A user line that is only a slash command's own markup (`<command-name>`, `<local-command-stdout>`, ...). */
function isCommandOnly(content: unknown): boolean {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('')
        : ''
  return /^\s*(<(command-[a-z]+|local-command-[a-z]+)>[\s\S]*?<\/\2>\s*)+$/.test(text)
}

/** A transcript that exists but holds no conversation (no assistant line, no user line of the owner's): it can't be resumed. */
export function conversationEmpty(agentDir: string, sessionId: string, claudeDir: string): boolean {
  if (!UUID.test(sessionId)) return false
  const p = findTranscript(agentDir, sessionId, claudeDir)
  if (p === null) return false
  try {
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line) continue
      try {
        const rec = JSON.parse(line) as { type?: unknown; isMeta?: unknown; message?: { content?: unknown } }
        if (rec.type === 'assistant') return false
        // Claude Code records slash commands (/exit) and their output as meta or command-only user lines: not a conversation
        if (rec.type === 'user' && rec.isMeta !== true && !isCommandOnly(rec.message?.content)) return false
      } catch {
        // a line being written
      }
    }
    return true
  } catch {
    return false
  }
}

// ---- the command ------------------------------------------------------------------------------------------------------------

/** The OS `cmdSupervise` warns on (a test swaps it), and the warning. */
export { superviseHost }
export const MAC_SUPERVISE_LINE = 'On a Mac, the Talos app runs thread sessions; this supervisor runs only Main.'
export async function cmdSupervise(env: BridgeEnv, args: string[], io: CliIO): Promise<number> {
  const home = env.home
  const [sub] = args
  if (sub === 'launchd') return (await import('./launchd.ts')).cmdSuperviseLaunchd(env, args.slice(1), io)
  if (sub === 'status') {
    let text: string
    try {
      text = readFileSync(join(home, SUPERVISOR_FILES.status), 'utf8').trim()
    } catch {
      io.err('talos-app: no supervisor has run yet')
      return 1
    }
    io.out(text)
    if (!lockHolder(home)) io.err('talos-app: no supervisor is running now; this is the last status it wrote')
    return 0
  }
  if (sub === 'stop' || sub === 'start') {
    // who is stopping, on positive evidence only: inside Claude Code (CLAUDECODE) it is an agent session's stop; with a thread
    // session's variables and no Claude Code, an agent's all the same. Anything else (a real terminal, ssh, a script) is the owner's
    // own Stop, the plain `stop` word, which an agent's start can't clear: the restrictive default.
    const agentVars = Boolean(process.env.TALOS_APP_WORKER_THREAD) || process.env.TALOS_SESSION_ROLE === 'worker'
    // Pantheon 2026-11-14: the agent may stop and start Main when asked; what stays the owner's is his own Stop. While it stands
    // (SUPERVISOR_FILES.stopped), the owner at a real terminal (a tty and not inside Claude Code) starts Main as before; from a
    // session (CLAUDECODE set, a faked tty or not: Fable R1-2) a start needs his recent words in a thread, or is refused in words.
    const realTerminal = io.isTerminal !== false && !process.env.CLAUDECODE && !agentVars
    const requestedAt = Date.now()
    const agentStart = sub === 'start' && !realTerminal
    const ownerStopped = agentStart && stopMarkerKind(home) === 'owner'
    if (ownerStopped && !(await import('../on-request-cli.ts')).ownerAskedRecently(env)) {
      io.err(
        'talos-app: the owner stopped Main; he can start it from the phone, or ask for it in a thread first (a terminal alone does not count: one can be faked).',
      )
      return 1
    }
    const plainStop = process.env.CLAUDECODE ? 'stop-session' : agentVars ? 'stop-terminal' : 'stop'
    // `--quit` (the app's quit-stop) marks the owner's Stop; a session's or a thread's stop never takes it
    const stopWord = plainStop === 'stop' && args.includes('--quit') ? 'stop-quit' : plainStop
    // Preserve the scope of a start authorized while no owner Stop stood until the supervisor takes it.
    const startWord = agentStart && !ownerStopped ? 'start-agent' : 'start'
    const ask = sub === 'stop' ? stopWord : args.includes('--anyway') ? (`${startWord}-anyway` as const) : startWord
    // the request is for the supervisor running NOW: one left for a later boot would act days after it was typed
    if (!lockHolder(home)) {
      io.err(`talos-app: no supervisor is running (start it with: talos-app supervise launchd install)`)
      return 1
    }
    const control = join(home, SUPERVISOR_FILES.control)
    const send = async (word: typeof ask) => {
      let timedOut = false
      const queued = await queueControl(home, word, requestedAt, async () => {
        for (let i = 0; i < CONTROL_TAKE_WAIT_MS / 250 && existsSync(control); i++) await io.sleep(250)
        if (existsSync(control)) {
          rmSync(control, { force: true })
          timedOut = true
        }
      })
      return queued ? (timedOut ? 'timed_out' : 'taken') : 'busy'
    }
    let sent = await send(ask)
    // An older running helper refuses a word it does not know (it renames the file away, so "taken" above is not proof): the quit's stop
    // must leave a marker, or Main would run on unattended after "Quit and stop". No marker in a few seconds: the plain Stop (#1655).
    if (sent === 'taken' && ask === 'stop-quit') {
      for (let i = 0; i < 12 && stopMarkerKind(home) === 'none'; i++) await io.sleep(250)
      if (stopMarkerKind(home) === 'none') sent = await send('stop')
    }
    if (sent === 'busy') {
      io.err('talos-app: another supervisor request is pending. Try again.')
      return 1
    }
    if (sent === 'timed_out') {
      io.err(
        `talos-app: the supervisor did not take the request in ${CONTROL_TAKE_WAIT_MS / 1000} s (see: talos-app supervise status)`,
      )
      return 1
    }
    io.out(`the supervisor took the request to ${sub} Main`)
    return 0
  }
  if (sub === 'restart-thread') return superviseRestartThread(home, env.userHome, args.slice(1), io)
  if (sub !== undefined) {
    io.err(`talos-app supervise: unknown ${sub} (status, launchd, stop, start, restart-thread, or nothing to run it)`)
    return 2
  }
  // APFS folds case, so the thread fence (worker-spec.ts) refuses every thread here by design; Main runs fine: warn only
  if (superviseHost.platform === 'darwin') io.err(MAC_SUPERVISE_LINE)
  return runSupervisor(home, env.userHome, io)
}

/**
 * `supervise restart-thread <thread>`: one thread session restarted through the running supervisor's own path (a control
 * wake: the session is parked, then started again resuming its conversation). Main is not a thread and is refused; so is a
 * thread that has no session of its own.
 */
function superviseRestartThread(home: string, userHome: string, args: string[], io: CliIO): number {
  const [id, ...rest] = args
  if (!id || rest.length > 0 || !ThreadId.safeParse(id).success) {
    io.err('usage: talos-app supervise restart-thread <thread>')
    return 2
  }
  if (!lockHolder(home)) {
    io.err('talos-app: no supervisor is running (start it with: talos-app supervise launchd install)')
    return 1
  }
  const cfg = readSupervisorConfig(home, userHome)
  let threads: ReturnType<typeof dedicatedThreads> = null
  try {
    if (!('error' in cfg))
      threads = dedicatedThreads(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), cfg.agentDir)
  } catch {
    threads = null
  }
  if (threads === null) {
    io.err('talos-app: the thread list cannot be read (config.json or the supervisor settings)')
    return 1
  }
  if (!threads.some((t) => t.id === id)) {
    io.err(
      `talos-app: ${id} has no session of its own (Main and shared threads are restarted with: talos-app supervise stop / start)`,
    )
    return 1
  }
  writeControl(
    home,
    {
      v: 1,
      thread_id: id,
      message_ids: [],
      at: new Date().toISOString(),
      reason: 'control',
      action: 'restart',
    },
    (msg, f) => io.err(`talos-app: ${msg}: ${String(f.error)}`),
  )
  io.out(`asked the supervisor to restart ${id}'s session`)
  return 0
}

/** Restart-on-update holds unless a LIVE bridge's fresh status.json says the governor is ok, off or unknown (update-restart.ts). */
function updateGovernorOf(home: string): string | null {
  const l = bridgeLiveness(join(home, 'status.json'), Date.now())
  return l.state === 'live' ? l.status.governor : null
}

/** The release this supervisor runs: its own commit, and the kit's (the sealed release's hook). */
function releaseIdNow(): string {
  const r = releaseHook(kitVendor(process.env))
  return `${BRIDGE_COMMIT ?? 'none'}|${'verified' in r && r.verified ? `${r.verified.hook}|${r.verified.helper ?? ''}${r.verified.state ? `|${Object.values(r.verified.state).join('|')}` : ''}` : 'home'}`
}

/**
 * The tmux this supervisor uses, or null when it must refuse (the lock is released and the line said). A Mac's panes are the app's, so a Mac with none
 * still runs (Main on the SDK needs none) and gets a host that refuses every call, never a tmux host named after a binary that is not
 * there. Linux and WSL do the same when Main's runtime is the SDK (read by the caller, the same read Main's start uses): `tmux_absent` is
 * audited once and one line says what is off. A CLI Main needs the pane, so no usable tmux still refuses there.
 */
async function tmuxForSupervisor(
  mac: boolean,
  sdk: boolean,
  audit: (e: string, f?: Record<string, string>) => void,
  io: CliIO,
  release: () => void,
  home: string,
): Promise<{ tmux: string | null; noTmuxLine: string | undefined } | null> {
  const found = resolveOnPath('tmux', loginShellEnv() ?? processEnv())
  // a Mac runs no tmux at all here (its panes are the app's): the binary is only named, never started
  const marker = join(home, NO_PANES_FILE)
  if (mac || (found !== null && (await TmuxPtyHost.usable(found)))) {
    rmSync(marker, { force: true }) // a marker an earlier no-tmux run left
    return { tmux: found, noTmuxLine: undefined }
  }
  if (!sdk) {
    release()
    io.err('talos-app supervise: tmux 3.2 or newer is needed (install the tmux package)')
    return null
  }
  audit('tmux_absent', { why: found ? 'unusable' : 'missing' })
  // the bridge reads it (terminal-flip.ts): no terminal request moves a session to a pane that cannot start
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 })
  writePrivate(marker, 'no tmux\n')
  io.out(
    "talos-app supervise: tmux 3.2 or newer is not installed: Main runs on the SDK without it, but CLI threads and the agent's screen stay off until it is (install the tmux package, then restart Talos)",
  )
  return { tmux: null, noTmuxLine: NO_TMUX_LINE }
}

/** Main's sign-in flag (main-sign-in-need.ts), looking with the environment Main runs in. `later`: what is built after Main is. */
function mainSignInNeed(
  home: string,
  audit: (event: string) => void,
  macLogin: (() => Record<string, string>) | undefined,
  later: () => { cache: LoginEnvCache; config: { env: Record<string, string>; claudePath: string } | null },
): MainSignInNeed {
  const env = () => {
    const { cache, config } = later()
    cache.refreshIfDue() // never the blocking read: this runs from the supervisor's one-second tick
    const base = macLogin?.() ?? cache.current()
    return base && dropTokenEnv({ ...base, ...config?.env, TALOS_APP_HOME: home })
  }
  const claude = (e: Record<string, string>) => resolveOnPath(later().config?.claudePath ?? 'auto', e)
  return new MainSignInNeed(home, { ...mainSignInLook(env, claude), now: () => performance.now() / 1000, audit })
}

async function runSupervisor(home: string, userHome: string, io: CliIO): Promise<number> {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const audit = auditTo(join(home, SUPERVISOR_FILES.log))
  auditInvoked(audit) // before any refusal: a start that exits silently still leaves this line (#1277)
  // the app's own helper (its plist is marked) never takes the Linux path: before the lock, any Main or any tmux
  if (process.env.TALOS_SUPERVISE_APP === '1' && !isMacAppHome(home, userHome)) return refusedMoved(io, audit, home)
  // the mark is the plist's word to this process alone: no login-shell read, thread session or tool below may inherit it
  delete process.env.TALOS_SUPERVISE_APP
  if (movedAway(home)) {
    audit('moved_away') // the agent is on another Mac: ends with 0, so launchd leaves it stopped, also after a restart of this Mac
    io.err(MOVED_AWAY_LINE)
    return 0
  }
  const first = readSupervisorConfig(home, userHome)
  if ('error' in first) return refusedSettings(io, audit, first.error, superviseHost.platform === 'darwin')
  if (!takeLockRecorded(home, audit)) return refusedSecond(io, audit, lockHolder(home))
  const socket = testSocket(audit)
  if (socket === null) {
    releaseLock(home)
    io.err('talos-app supervise: TALOS_SUPERVISOR_TMUX_SOCKET must be a plain name, not default')
    return 1
  }
  const mac = isMacAppHome(home, userHome)
  const pane = await tmuxForSupervisor(mac, first.runtime === 'sdk', audit, io, () => releaseLock(home), home)
  if (pane === null) return 1
  const { tmux, noTmuxLine } = pane
  const conf = join(home, SUPERVISOR_FILES.tmuxConf)
  if (tmux) writePrivate(conf, TMUX_CONF)
  const host = mainPaneHost({
    tmux,
    conf,
    socket,
    launchDir: join(home, SUPERVISOR_FILES.launchDir),
    ...(noTmuxLine ? { noTmuxLine } : {}),
  })
  const stoppedFlag = join(home, SUPERVISOR_FILES.stopped)
  /** `claude agents --json` of the owner's claude, with Main's environment; null when it cannot be read in 10 s. */
  const listAgents = async (mainEnv: Record<string, string>) => {
    const c = readSupervisorConfig(home, userHome)
    const claude = resolveOnPath('error' in c ? 'auto' : c.claudePath, mainEnv)
    if (!claude) return null
    return listClaudeAgents(claude, mainEnv)
  }
  /** For a stop, a line to the phone. Never waits. */
  const tellOwner = ownerTeller({
    home,
    view: viewCommand(socket ?? TMUX_SOCKET, conf, MAIN_TMUX_SESSION),
    audit,
  })
  const fsw = firstStartWiring(home, audit, {
    statusPath: join(home, SUPERVISOR_FILES.status),
    writePrivate,
  })
  let lifecycle: WorkerLifecycle | null = null
  let mainExtras: MainStateExtras | undefined
  const macMain = mac ? macMainWiring(home, userHome, audit, listAgents, tellOwner) : undefined
  const main: MainRuntime = new MainRuntime(
    home,
    {
      authExpired: () => main.signInLine(signIn?.expired()), // the sign-in driver keeps who is waiting (signin.ts)
      signInNeed: mainSignInNeed(home, audit, macMain?.login, () => ({ cache: loginEnv, config: launchCfg() })),
      host,
      identity: systemIdentity,
      session: MAIN_TMUX_SESSION,
      // read at every start; settings that cannot be read start nothing (never quietly the defaults)
      config: () => readSupervisorConfig(home, userHome),
      saveSessionId: (id) => saveSessionId(home, id, userHome),
      saveFlag: (flag, value) => saveMainFlag(home, flag, value),
      markConversationSeen: (id) => markConversationSeen(home, id, userHome),
      // built again at every start: an owner who changes a profile and restarts gets the change
      // Main's bridge uses this supervisor's Talos home (it writes the status.json read here), unless the settings name another
      loginEnv: () => dropTokenEnv({ ...(macMain?.login() ?? loginShellEnv() ?? processEnv()), TALOS_APP_HOME: home }),
      ...(macMain ? { macSdk: macMain.macSdk, appAway: macMain.appAway, appSpeaks: macMain.appSpeaks } : {}),
      resolveClaude: (p, e) => resolveOnPath(p, e),
      isDir: isDirectory,
      newSessionId: () => randomUUID(),
      now: () => performance.now() / 1000,
      wallMs: () => Date.now(),
      random: () => Math.random() * 2 - 1,
      publish: (s, x) => {
        mainExtras = x // what the restart actor reads Main waiting at (main-request.ts)
        fsw.publish(s, x)
      },
      firstStart: fsw.firstStart,
      notesShown: fsw.notesShown,
      audit,
      tell: (e) => tellOwner(e),
      reachConnect: connectOnce,
      takeover: async (ours, mainEnv) =>
        checkTakeover({
          // the thread sessions this supervisor runs are ours too: never "another session holding the channel"
          ourPgids: new Set([...ours, ...(lifecycle?.ownedPgids() ?? [])]),
          botPid: readBotPid(
            join(mainEnv.TELEGRAM_STATE_DIR || join(userHome, '.claude', 'channels', 'telegram'), 'bot.pid'),
          ),
          bridgePid: readBridgePid(join(mainEnv.TALOS_APP_HOME || home, 'bridge.pid')),
          agents: await listAgents(mainEnv),
          proc: (pid) => procOf(pid),
        }),
      listAgents: (mainEnv) => listAgents(mainEnv),
      // Main's own config folder (its CLAUDE_CONFIG_DIR), never the supervisor's
      sessionSaved: (dir, id, mainEnv) => sessionSaved(dir, id, mainClaudeDir(mainEnv, userHome)),
      conversationEmpty: (dir, id, mainEnv) => conversationEmpty(dir, id, mainClaudeDir(mainEnv, userHome)),
      readBridgeStatus: (talosHome) => readStatusFile(join(talosHome || home, 'status.json')),
      // Claude Code in Main writes its log under Main's XDG_CACHE_HOME (from the login shell), not the supervisor's
      mcpLogReason: (dir, mainEnv) => mcpLogReason(dir, mainEnv.XDG_CACHE_HOME || join(userHome, '.cache')),
    },
    undefined,
    undefined, // ask cards: the default (none)
    macMain
      ? {
          paneGone: macMain.paneGone,
          paneUp: macMain.paneUp,
          appHere: macMain.appHere,
          otherBridge: macMain.otherBridge,
        }
      : undefined,
  )
  // Thread sessions (P3d2): the manager runs, publishes workers.json (workers_supported: false until P3d3; true only under the sandbox seam) and adopts what a supervisor before it left running; with no dedicated thread it starts nothing.
  const loginEnv = new LoginEnvCache(
    () => loginShellEnvAsync(process.env.SHELL || '/bin/bash', processEnv()),
    () => performance.now() / 1000,
  )
  const launchCfg = () => {
    const c = readSupervisorConfig(home, userHome)
    return 'error' in c ? null : c
  }
  const pairedDevices = new DeviceStore(join(home, 'devices.json'))
  // Main's restart on request (agent-request.json) and its answer file (main-restart-check.json): only while this one holds the lock
  const restartActor = restartActorWiring({
    holdsLock: () => holdsLock(home),
    firstStartRuns: () => main.firstStartRuns,
    startRuns: () => main.startRuns,
    home,
    userHome,
    audit,
    main,
    host,
    stoppedFlag,
    readConfig: readSupervisorConfig,
    resolveClaude: resolveOnPath,
    loginEnv,
    extras: () => mainExtras,
    pinnedKey: (id) => pairedDevices.pinnedKey(id),
    reviveBridge: () => main.reviveBridge(),
    appTakesMain: () => main.appTakesMain(), // a failed start is not the owner's to look at while the app brings Main back (#2426)
    closeBridge: () => main.closeBridge(), // the owner's restart also replaces a frozen or disconnected bridge (#2181)
  })
  // the owner's switch for thread sessions (supervisor.json `workers`): off, every thread goes to Main and none is started
  const workersEnabled = () => launchCfg()?.workers !== false
  if (!workersEnabled()) audit('workers_off', { why: 'supervisor.json workers: false' })
  // the hook's fences at each start: every configured thread's folder (the last read kept while config.json cannot be read)
  const fencedFolders = threadFolderReader(home)
  const configReaders = workerConfigReaders(home, userHome, launchCfg, audit, () => {
    const started = main.launchEnv()
    if (started) return started.known ? started.env : MAIN_ENV_UNKNOWN
    const e = loginEnv.current()
    return e ? buildLaunchEnv(e, launchCfg()?.env ?? {}) : {}
  })
  let signIn: SignInDriver | null = null // the supervisor's own sign-in (signin.ts)
  let signInDesk: SignInDesk | null = null
  // built after Main is attached (startInOrder), never before: its heartbeat runs on its own timer
  let workerPort: WorkerPort | null = null
  const sdkLink = makeSdkLink() // the pane lifecycle's port and the SDK runner (built below) share one port and this link
  const getWorkerPort = (): WorkerPort =>
    (workerPort ??= workerPortFor({
      home,
      userHome,
      ...(noTmuxLine ? { noTmuxLine } : {}),
      tmux: tmux
        ? { bin: tmux, conf, socket, launchDir: join(home, SUPERVISOR_FILES.launchDir), identity: systemIdentity }
        : null,
      main,
      launchCfg,
      workersEnabled,
      configReaders,
      fencedFolders,
      loginEnv,
      resolveOnPath,
      claudeDirOf: mainClaudeDir,
      sessionSaved,
      findTranscript,
      newSessionId: () => randomUUID(),
      listAgents,
      updateGovernor: () => updateGovernorOf(home),
      releaseId: releaseIdNow,
      signInCard: () => signInDesk?.cardState() ?? 'none',
      pinnedKey: (id) => pairedDevices.pinnedKey(id),
      holdsLock: () => holdsLock(home),
      sdk: sdkLink,
      audit: configReaders.auditMove,
    }))
  // A Mac's panes, workers.json and the pane threads' wake and control files are the app's (its WorkerManager): this supervisor runs Main and the SDK runner only there. A pane lifecycle here would refuse every thread and publish that over the app's file every pass.
  const makeLifecycle = (): WorkerLifecycle | null => (mac ? null : createWorkerLifecycle(getWorkerPort(), realClock))
  let workersNow: WorkerSnapshot | null = null // workers.json as last published
  const workers = {
    entry: (id: string) => workersNow?.file.threads[id],
    restart: (id: string) => restartAfterSignIn(sdkLink, lifecycle, id),
    closed: (id: string) => closedForSignIn(sdkLink, configReaders.threads(), id),
  }
  signIn = signInDriverFor({
    home,
    userHome,
    env: () => dropTokenEnv({ ...(loginShellEnv() ?? processEnv()), TALOS_APP_HOME: home }),
    claude: (env) => resolveOnPath(launchCfg()?.claudePath ?? 'auto', env),
    main,
    stoppedFlag,
    runtime: () => launchCfg()?.runtime ?? null,
    threads: configReaders.threads,
    workers,
    audit,
  })
  // its link goes to the phone as a card, and the owner's signed code comes back (signin-desk.ts)
  const desk = new SignInDesk({ home, signIn, pinnedKey: (id) => pairedDevices.pinnedKey(id), audit })
  signInDesk = desk
  audit('supervisor_start', { pid: String(process.pid) })
  const control = join(home, SUPERVISOR_FILES.control)
  rmSync(control, { force: true }) // a request no supervisor was there to take is not this one's
  // the owner's stop holds across restarts and reboots, until their start; the lock is read back right before Main is touched (a takeover race settles here)
  const pollControl = mainControlPoll(home, main, audit)
  const started = await startInOrder({
    holdsLock: () => lockHeldAtStart(home, io.lockStartOf, io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))),
    lockLost: () => {
      audit('lock_lost')
      io.err('talos-app supervise: another supervisor took over')
    },
    beforeMain: () => openLedger(sdkLink, home, configReaders.auditMove),
    attachMain: () => attachWhilePolling(home, main, first.startOnLaunch, pollControl, restartActor, audit),
    makeLifecycle,
  })
  if (!started) {
    // lost the takeover race to another supervisor: it is the owner, so this one leaves quietly (see the lock check above)
    audit('another_supervisor_running', { pid: String(process.pid) })
    return 0
  }
  lifecycle = started.lifecycle
  const sdk = startSupervisorSdk(
    {
      home,
      port: getWorkerPort,
      configReaders,
      audit: configReaders.auditMove,
      link: sdkLink,
      lifecycle: () => lifecycle,
      resolveClaude: (e) => resolveOnPath(launchCfg()?.claudePath ?? 'auto', e),
      authExpired: (thread) => main.signInLine(signIn?.expired(thread)),
      signInHeard: (m) => main.threadSignIn(m),
    },
    userHome,
  )
  // the bridge is another process: what happens to a session reaches it as lines in worker-events.jsonl (event-log.ts)
  const panes = started.lifecycle
  if (panes) {
    void logWorkerEvents(panes, { home, audit })
    void (async () => {
      for await (const s of panes.observe()) workersNow = s
    })()
  } else audit('pane_lifecycle_off', { why: 'the app runs the pane threads' })
  let stopping = false
  // #1277: on the Mac app's helper any signal ends it NON-zero (KeepAlive SuccessfulExit=false restarts it; a restart honours the stop flag). Elsewhere a signal is a clean stop: the systemd unit's own stop must leave it inactive, not failed.
  let exitCode = 0
  const { promise: finished, resolve: done } = Promise.withResolvers<void>()
  const quit = async (why: string, code = 0) => {
    if (stopping) return
    stopping = true
    exitCode = code
    const lc = lifecycle
    await quitInOrder({
      stopTimers: () => {
        clearInterval(timer)
        wakeWatch.close()
        stopPhoneRestarts()
        signIn?.cancel()
        desk.close()
      },
      mainHalt: () => main.halt(),
      mainIdle: () => main.idle(),
      mainDetach: () => main.detach(),
      lifecycleDetach: lc ? () => lc.detach() : null,
      sdkStop: () => Promise.all([sdk.stop(), main.sdkIdle()]).then(() => {}),
    })
    audit('supervisor_exit', { why })
    releaseLock(home)
    done()
  }
  const lockLost = lockWatch(home, io.lockStartOf, audit)
  const stopPhoneRestarts = watchPhoneRestarts({
    home,
    userHome,
    main,
    audit,
    pinnedKey: (id) => pairedDevices.pinnedKey(id),
    active: () => !stopping && holdsLock(home),
  })
  const timer = setInterval(async () => {
    if (stopping) return
    try {
      if (lockLost()) {
        audit('lock_lost') // proven, or five failed probes in a row (lock.ts): two must never restart or signal one Main
        await quit('lock lost')
        return
      }
      if (movedAway(home)) {
        await main.stop({ quiet: true })
        await quit('moved away')
        return
      }
      if (!(await pollControl())) return
      sdk.tick() // its own in-flight guard (sdk-wiring.ts): a slow cold start never holds this loop
      await signIn?.tick()
      await desk.tick()
      await restartActor.tick()
      if (!main.startRuns) await main.tick() // it would only queue up behind that start, one more every second
    } catch (e) {
      // nothing in one pass may end supervision: it is logged, and the next pass runs
      audit('tick_failed', { error: String((e as Error)?.message ?? e) })
    }
  }, 1_000)
  const wakeMain = noOverlap(async () => {
    if (!stopping && !main.startRuns) await main.tick()
  }, audit)
  const onWake = gatedWake({ home, stopping: () => stopping, pollControl, audit }, () => {
    sdk.tick() // never behind Main: its pass can take long, a thread's wake must not wait for it
    wakeMain()
  })
  const wakeWatch = watchWakes({ home, onWake })
  process.once('SIGTERM', () => void quit('SIGTERM', mac ? 143 : 0))
  process.once('SIGINT', () => void quit('SIGINT', mac ? 130 : 0))
  await finished
  return exitCode
}

/** Takes the owner's request by renaming it first: a request written while this one is read is not lost. */
/** How long `talos-app supervise start|stop` waits for the running supervisor to take its request (it looks every second). */
const CONTROL_TAKE_WAIT_MS = 5_000
/** The last rename error said for the control file: said once until it changes or a take works. */
let lastControlError: string | null = null
const auditOnce = (audit: ((e: string, f?: Record<string, string>) => void) | undefined, code: string) => {
  if (lastControlError === code) return
  lastControlError = code
  audit?.('control_unreadable', { error: code })
}

/** The words `talos-app supervise start|stop` writes, each with one newline, and nothing else is ever acted on. */
export { CONTROL_WORDS }

/**
 * Who stopped Main, as the stop marker (SUPERVISOR_FILES.stopped) records it. The plain `stop` word is the owner's own Stop and
 * writes only a time, which is also the format every marker had before agent stops existed, so any marker that does not say an
 * agent wrote it is read as the owner's (the safe side: a terminal can't clear it).
 */
export function stopMarkerText(word: string, now: Date = new Date()): string {
  if (word === 'stop-quit') return `${now.toISOString()}\nstopped-by: owner-quit\n`
  const who = word === 'stop-session' ? 'session' : word === 'stop-terminal' ? 'terminal' : null
  return who === null ? `${now.toISOString()}\n` : `${now.toISOString()}\nstopped-by: agent ${who}\n`
}
/**
 * The stop marker to write for a stop word, or undefined to keep the one there: an agent's stop never turns the owner's standing
 * Stop into one an agent can undo.
 */
export function stopMarkerAfter(home: string, word: string, now: Date = new Date()): string | undefined {
  if (word !== 'stop' && stopMarkerKind(home) === 'owner') return undefined
  return stopMarkerText(word, now)
}
/**
 * Main's first start, which can hang for minutes (a slow resume, an MCP server that never answers). Meanwhile the owner's Stop and Start
 * are taken, and so is a restart request (it ends this start and begins another). As in the supervisor's loop, the lock comes first, then
 * Stop and Start, then the restart, which waits while a Stop is being carried out (never for a Start: that can hang just the same).
 */
async function attachWhilePolling(
  home: string,
  main: MainRuntime,
  startOnLaunch: boolean,
  poll: () => Promise<boolean>,
  restarts: { tick: () => Promise<void> },
  audit: (event: string, fields?: Record<string, string>) => void,
) {
  const pass = async () => {
    if (await poll()) await restarts.tick()
  }
  const timer = setInterval(() => {
    if (holdsLock(home)) void pass().catch((e) => audit('tick_failed', { error: String(e) }))
  }, 1_000)
  try {
    // a stop that stands holds across restarts and reboots
    await main.attachOrStart(startOnLaunch && !existsSync(join(home, SUPERVISOR_FILES.stopped)))
  } finally {
    clearInterval(timer)
  }
}
/**
 * Takes the owner's Stop or Start. False while a Stop is being carried out: the rest of the pass waits for it. A Start is begun and not
 * waited for: it can hang for minutes, and a restart request (or another Stop) is what ends it.
 */
function mainControlPoll(
  home: string,
  main: MainRuntime,
  audit: (event: string, fields?: Record<string, string>) => void,
) {
  const path = join(home, SUPERVISOR_FILES.control)
  let applying = 0
  return async () => {
    const ask = main.status().phase === 'stopping' ? null : claimControl(path, audit)
    if (ask?.startsWith('start')) {
      void applyControl(home, ask, main).catch((e) =>
        audit('tick_failed', { error: String((e as Error)?.message ?? e) }),
      )
    } else if (ask) {
      applying++
      try {
        await applyControl(home, ask, main)
      } finally {
        applying--
      }
    }
    return applying === 0
  }
}

export async function applyControl(
  home: string,
  ask: string | null,
  main: Pick<MainRuntime, 'stop' | 'start'>,
): Promise<void> {
  const stoppedFlag = join(home, SUPERVISOR_FILES.stopped)
  if (ask === 'stop' || ask === 'stop-quit' || ask === 'stop-session' || ask === 'stop-terminal') {
    const text = stopMarkerAfter(home, ask)
    if (text !== undefined) writePrivate(stoppedFlag, text)
    await main.stop()
  } else if (ask === 'start' || ask === 'start-anyway' || ask === 'start-agent' || ask === 'start-agent-anyway') {
    if (ask.startsWith('start-agent') && stopMarkerKind(home) === 'owner') return
    rmSync(stoppedFlag, { force: true })
    await main.start({ anyway: ask.endsWith('-anyway') })
  }
}
/** 'owner' (or an unreadable marker), 'agent' (a stop run from a session or a terminal), or 'none' when Main is not stopped. */
export function stopMarkerKind(home: string): 'none' | 'owner' | 'agent' {
  const path = join(home, SUPERVISOR_FILES.stopped)
  if (!existsSync(path)) return 'none'
  try {
    return /^stopped-by: agent (?:session|terminal)$/m.test(readFileSync(path, 'utf8').slice(0, 256))
      ? 'agent'
      : 'owner'
  } catch {
    return 'owner'
  }
}
const CONTROL_MAX_BYTES = 64

/**
 * Takes the owner's ask from the control file: renamed aside (so it is acted on once), then read with one open that refuses a
 * link (O_NOFOLLOW), only a regular file of at most CONTROL_MAX_BYTES, and only exactly one of CONTROL_WORDS with its newline;
 * anything else is removed unread and audited, never acted on. The guard keeps sessions from writing it (guards/rules.ts);
 * same-uid code outside the guards is not stopped by this (a root-owned boundary is the P3c2 note's).
 */
export function claimControl(path: string, audit?: (e: string, f?: Record<string, string>) => void): string | null {
  // a name nobody can guess and put a folder at beforehand (one that would fail every rename, silently)
  const mine = `${path}.${randomBytes(8).toString('hex')}`
  try {
    renameSync(path, mine)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'error'
    if (code !== 'ENOENT') auditOnce(audit, code)
    return null
  }
  lastControlError = null
  try {
    const f = readSmallFile(mine, CONTROL_MAX_BYTES)
    const word = f.kind === 'data' ? /^([a-z-]+)\n?$/.exec(f.text)?.[1] : undefined
    if (word !== undefined && (CONTROL_WORDS as readonly string[]).includes(word)) {
      // A later Stop can land between authorization and publication. The published inode
      // carries the request time through the rename, including for an owner's signed Start.
      if (word.startsWith('start') && stoppedAfter(dirname(path), Math.round(statSync(mine).mtimeMs))) {
        audit?.('control_refused', { why: 'a newer Stop is standing' })
        return null
      }
      return word
    }
    audit?.('control_refused', { why: f.kind === 'data' ? 'not one of the control words' : 'not a small regular file' })
    return null
  } finally {
    rmSync(mine, { recursive: true, force: true })
  }
}
