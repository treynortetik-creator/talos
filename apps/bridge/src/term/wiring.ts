// Builds the terminal view's service for a live main bridge (bridge.ts): the tmux control client on the supervisor's own socket
// and config, the audit in the history store, and which tmux session a target names. Without tmux there is no service: the Mac
// does not list term-view/1 and an open is answered `unsupported`. Typing (the 'type' tier, term-type/1) writes with the normal
// `send-keys -H` on its own tmux invocation after leaving copy mode, aimed at the pane by its id; never through the read-only
// control client, and not through key-guard.ts (those are the owner's keys, as at the keyboard). The bytes are never logged.
import { MAIN_TMUX_SESSION, otherAgent, SHELL_OPENED_PREFIX, ThreadId, TMUX_SOCKET } from '@talos-app/protocol'
import { resolveOnPath } from '../claude-path.ts'
import { type BridgeContext, postSystemNotice } from '../context.ts'
import { cleanDeviceName } from '../enrollment.ts'
import { configSyncFrame } from '../frames-out.ts'
import { configuredRuntime } from '../sdk-thread/default-runtime.ts'
import { noPanesMarked, TerminalFlip } from '../sdk-thread/terminal-flip.ts'
import type { PaneIO } from '../session/typed-command.ts'
import { processEnv } from '../supervisor/launch-env.ts'
import { SUPERVISOR_FILES } from '../supervisor/lock.ts'
import { isMacAppHome } from '../supervisor/mac-main.ts'
import { runTool } from '../supervisor/proc.ts'
import {
  isValidSessionName,
  parseCapture,
  parsePaneState,
  REMOTE_TYPED_OPTION,
  TmuxCommands,
  testSocket,
} from '../supervisor/tmux-commands.ts'
import { readSupervisorWorkers, writeControl } from '../worker/files.ts'
import { TermAudit } from './audit.ts'
import { cleanEnv, type OpenSource, tmuxSourceOpener } from './control.ts'
import { TermService, type TermServiceDeps } from './service.ts'
import { type ShellOpener, shellOpener, shellSockPath } from './shell-link.ts'

export type TermWiringOptions = {
  /** Test seam: where a view's pane comes from (a real tmux in production). */
  openSource?: OpenSource
  /** Test seam: types bytes into a pane (a real `send-keys` in production), or nothing: no typing, as on a Mac that cannot. */
  writeKeys?: ((session: string, paneId: string, bytes: Uint8Array) => Promise<boolean>) | null
  /** Test seam: the pane a built-in is typed into and read back from (a real tmux in production), or null: none, as on a Mac without tmux. */
  panes?: PaneIO | null
  /** Test seam: where "the owner typed just now" is recorded (a tmux session option in production). */
  noteTyping?: (session: string, atSeconds: number) => void
  /** Test seam: where the mark is removed. */
  clearTyping?: (session: string) => void
  /** Test seam: where a shell comes from (the Mac app's shell.sock in production, on a Mac), or null: no shell, as on a computer that is not a Mac. */
  openShell?: ShellOpener | null
  /** Test seam: what is done when a shell was opened (production: one fixed-text row in Main, pushed to the devices). Null: nothing. */
  shellOpened?: ((deviceId: string) => void) | null
  /** Test seam: the system the shell tier needs the Mac app of (default: this one). */
  platform?: string
  /** Test seam: no terminal service at all, as on a Mac without tmux. */
  off?: boolean
  /** Test seam: the terminal-on-demand controller (default: the real one on this config; null: none). */
  flip?: NonNullable<TermServiceDeps['flip']> | null
  idleS?: number
  maxS?: number
}

/** Terminal on demand (sdk-thread/terminal-flip.ts) on this bridge's config: the one field, `runtime`, written through the config's own update. */
export function terminalFlip(ctx: BridgeContext, home: string): TerminalFlip {
  const flip = new TerminalFlip({
    home,
    clock: ctx.clock,
    mainSdk: () => ctx.env.mainSdk === true,
    mainPaneIsApps: () => isMacAppHome(home, ctx.env.userHome),
    noPanes: () => noPanesMarked(home) || readSupervisorWorkers(home)?.supervisor.sdk_only === true,
    anotherAgents: (id) => ctx.config.anotherAgents(id),
    runtime: (id) => {
      ctx.config.reloadIfChanged() // the owner may have edited it by hand
      const t = ctx.config.thread(id)
      if (otherAgent(t) !== undefined) return null // a terminal is Claude's: its thread is never switched to one
      return t ? configuredRuntime(ctx.config.config, t, ctx.config.sdkDefault) : null
    },
    inherited: (id) => ctx.config.thread(id)?.runtime === undefined,
    defaultOn: () => ctx.config.sdkDefault,
    setRuntime: (id, to, restoreDefault) => {
      const after = ctx.config.update(
        (c) => ({
          ...c,
          threads: c.threads.map((t) => {
            if (t.id !== id) return t
            const { runtime: _old, ...rest } = t
            return restoreDefault ? rest : { ...rest, runtime: to }
          }),
        }),
        { flip: true }, // not told to the flip itself: only someone else's write is the owner's choice
      )
      // the devices hold the old rev until told: their next settings change would be refused
      void ctx.transport
        .sendDurable(configSyncFrame(ctx.clock.now(), after))
        .then(() => ctx.config.markSynced(after))
        .catch((e) => ctx.log.warn('config.sync not sent', { error: (e as Error).message }))
      return true
    },
    // the Mac's own Resume: a control wake, which the pane engine turns into a start (held until the SDK side has let go of the thread)
    startPane: (thread) =>
      writeControl(home, {
        v: 1,
        thread_id: thread,
        message_ids: [],
        at: new Date(ctx.clock.now()).toISOString(),
        reason: 'control',
        action: 'resume',
      }),
    audit: (e, f) => ctx.log.info(e, f ?? {}),
  })
  // the owner (config.patch, drive config, Settings) set the runtime himself: the flip's record goes, and nothing is given back over it
  ctx.config.onRuntimeSet = (id) => flip.ownerSet(id)
  return flip
}

/** The tmux session of a target: `main` is the agent's own, a thread id is that thread's own session (`t-<id>`), else none. */
export function sessionOfTarget(ctx: Pick<BridgeContext, 'config'>, target: string): string | null {
  if (target === 'main') return MAIN_TMUX_SESSION
  if (!ThreadId.safeParse(target).success || !ctx.config.thread(target)) return null
  const name = `t-${target}`
  return isValidSessionName(name) ? name : null
}

export type TmuxKeysOptions = {
  tmux: string
  configPath: string
  socket: string
  env: Record<string, string>
  /** Test seam: how tmux is run. */
  run?: typeof runTool
}

/**
 * Typing into a pane with real tmux: `send-keys -H` (the bytes as hex, so no byte is ever read as a key name, a format or the end
 * of a command) after leaving copy mode, in ONE invocation, aimed at the pane by its id. Not key-guard.ts: these are the owner's
 * keys. And the supervisor's "owner at the keyboard" mark, a session option (supervisor/tmux-host.ts clientActivities reads it).
 */
export function tmuxKeys(o: TmuxKeysOptions) {
  const cmd = (session: string, paneId?: string) => new TmuxCommands(o.tmux, o.configPath, session, o.socket, paneId)
  const run = o.run ?? runTool
  const noop = () => undefined
  // The owner mark is set and cleared ONE AFTER ANOTHER in the order asked: two tmux processes started together can finish in
  // either order, and a late set would outlive the clear that came after it.
  let marks: Promise<unknown> = Promise.resolve()
  const mark = (argv: string[]) => {
    // never rejects, so one failed call does not stop the next
    marks = marks.then(() => run(argv, o.env, 5_000)).then(noop, noop)
  }
  return {
    async writeKeys(session: string, paneId: string, bytes: Uint8Array): Promise<boolean> {
      if (!isValidSessionName(session) || bytes.length === 0) return false
      return (await run(cmd(session, paneId).sendBytesLeavingMode(bytes), o.env, 10_000)).ok
    },
    noteTyping(session: string, atSeconds: number): void {
      if (isValidSessionName(session)) mark(cmd(session).setOption(REMOTE_TYPED_OPTION, String(atSeconds)))
    },
    clearTyping(session: string): void {
      if (isValidSessionName(session)) mark(cmd(session).unsetOption(REMOTE_TYPED_OPTION))
    },
  }
}

/** Typing a built-in into a session's pane and reading it back: the same `send-keys -H` writer as the terminal view, plus one capture. */
export function tmuxPaneIO(o: TmuxKeysOptions): PaneIO {
  const keys = tmuxKeys(o)
  const run = o.run ?? runTool
  const cmd = (session: string, paneId?: string) => new TmuxCommands(o.tmux, o.configPath, session, o.socket, paneId)
  return {
    async livePane(session, expectedPid) {
      if (!isValidSessionName(session)) return null
      const r = await run(cmd(session).paneState(), o.env, 5_000)
      const st = r.ok ? parsePaneState(r.out) : null
      return st && !st.dead && (expectedPid === undefined || st.pid === expectedPid) ? st.paneId : null
    },
    write: (session, paneId, bytes) => keys.writeKeys(session, paneId, bytes),
    async captureEscaped(session, paneId) {
      if (!isValidSessionName(session)) return null
      const r = await run(cmd(session, paneId).captureEscaped(), o.env, 5_000)
      return r.ok ? parseCapture(r.out) : null
    },
    async capture(session, paneId) {
      if (!isValidSessionName(session)) return null
      const r = await run(cmd(session, paneId).captureRecent(40), o.env, 5_000)
      return r.ok ? parseCapture(r.out) : null
    },
  }
}

/** The pane access of a live main bridge: the test's, none when it asks for none, else real tmux when this Mac has it. */
export function createPaneIO(home: string, o: TermWiringOptions = {}): PaneIO | undefined {
  if (o.off) return undefined
  if (o.panes !== undefined) return o.panes ?? undefined
  const tmux = resolveOnPath('tmux', processEnv())
  if (!tmux) return undefined
  const socket = testSocket(() => {}) ?? TMUX_SOCKET
  return tmuxPaneIO({
    tmux,
    configPath: `${home}/${SUPERVISOR_FILES.tmuxConf}`,
    socket,
    env: cleanEnv(processEnv()),
  })
}

/**
 * A shell was opened on the Mac app: the bridge's own fixed words, never anyone's. One system row in Main, a durable reply the
 * relay pushes to the owner's devices like any other (trust `system`: not sent to the agent, so it holds no words for it). The
 * only part of it that is not ours is the device's name, which is cleaned the way every other device name is. The reply carries
 * `shell_opened{device_id}`: the relay pushes it through quiet hours to every device except the one that opened the shell, and the
 * row itself is in Main on every device (docs/PROTOCOL.md, "The shell").
 */
export function shellOpenedText(deviceName: string): string {
  return `${SHELL_OPENED_PREFIX}${cleanDeviceName(deviceName)}.`
}
function noteShellOpened(ctx: BridgeContext, deviceId: string): void {
  void postSystemNotice(ctx, shellOpenedText(ctx.devices.get(deviceId)?.name ?? ''), { shellOpened: deviceId }).catch(
    (e) => ctx.log.warn('shell open notice not posted', { error: (e as Error).message }),
  )
}

export function createTermService(
  ctx: BridgeContext,
  home: string,
  o: TermWiringOptions = {},
): TermService | undefined {
  ctx.panes = createPaneIO(home, o) // typing a built-in into a session's pane (session/typed-command.ts) rides the same tmux
  if (o.off) return undefined
  let openSource = o.openSource
  let writeKeys = o.writeKeys === null ? undefined : o.writeKeys
  let noteTyping = o.noteTyping
  let clearTyping = o.clearTyping
  if (!openSource) {
    const tmux = resolveOnPath('tmux', processEnv())
    if (!tmux) return undefined
    const socket = testSocket(() => {}) ?? TMUX_SOCKET
    const configPath = `${home}/${SUPERVISOR_FILES.tmuxConf}`
    openSource = tmuxSourceOpener({ tmux, configPath, socket, log: (line) => ctx.log.warn(line) })
    const keys = tmuxKeys({ tmux, configPath, socket, env: cleanEnv(processEnv()) })
    if (o.writeKeys === undefined) writeKeys = keys.writeKeys // null: a test asks for a Mac that cannot type
    noteTyping ??= keys.noteTyping
    clearTyping ??= keys.clearTyping
  }
  // The shell tier is the Mac app's: a login shell it runs and shows an indicator for. No Mac, no shell (a test may say otherwise).
  const openShell =
    o.openShell === null
      ? undefined
      : (o.openShell ??
        ((o.platform ?? process.platform) === 'darwin'
          ? shellOpener({ sockPath: () => shellSockPath(home), clock: ctx.clock, log: ctx.log })
          : undefined))
  const shellOpened = o.shellOpened === undefined ? (deviceId: string) => noteShellOpened(ctx, deviceId) : o.shellOpened
  // an optional view: a record that cannot be read (the service closes what a stop left open) switches it off, not the bridge
  try {
    return new TermService({
      clock: ctx.clock,
      log: ctx.log,
      send: (frame) => ctx.transport.sendEphemeral(frame),
      openSource,
      audit: new TermAudit(ctx.store.db),
      mainSdk: ctx.env.mainSdk === true,
      sessionOf: (t) => sessionOfTarget(ctx, t),
      ...(o.flip === null ? {} : { flip: o.flip ?? terminalFlip(ctx, home) }),
      typeViewOpening: () => ctx.dialogs?.publishTabsWanted(), // the Mac stops pressing arrows there
      deviceOk: (id) => ctx.devices.pinnedKey(id) !== undefined,
      ...(openShell ? { openShell } : {}),
      ...(openShell && shellOpened ? { shellOpened } : {}),
      ...(writeKeys ? { writeKeys } : {}),
      ...(noteTyping ? { noteTyping } : {}),
      ...(clearTyping ? { clearTyping } : {}),
      ...(o.idleS !== undefined ? { idleS: o.idleS } : {}),
      ...(o.maxS !== undefined ? { maxS: o.maxS } : {}),
    })
  } catch (e) {
    ctx.log.warn('the remote terminal is off', { reason: (e as Error).message })
    return undefined
  }
}
