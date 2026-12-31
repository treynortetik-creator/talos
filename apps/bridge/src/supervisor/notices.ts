// Telling the owner (the contract's section 6): the notice text for each supervisor event, and a line to the phone for what
// needs the owner when nobody may be at this computer (the Mac app shows the banner itself).
// The text is ours: fixed phrases, the agent's cleaned name and the command that opens Main's screen. Text the agent
// or a log can shape (an MCP error) is never put in it: `talos-app supervise status` shows that.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAIN_START,
  type MainNeedsYou,
  type MainStopReason,
  type SupervisorNoticeT,
  ThreadId,
} from '@talos-app/protocol'
import { type Clock, realClock } from '../clock.ts'
import { keepLocalLine, noServer, SIGN_IN_HERE_LINE } from '../local-lines.ts'
import { postSystemFrame, systemRowFrame } from '../system-post.ts'
import { superviseHost } from './host-platform.ts'
import { processEnv } from './launch-env.ts'
import { SUPERVISOR_FILES } from './lock.ts'
import { noticeOutbox } from './notice-outbox.ts'
import { type Blocker, blockerText } from './takeover.ts'
import { type LimitKind, usageLimitWords } from './usage-limit.ts'

/** What Main's supervisor reports, for the owner. */
export type MainEvent =
  /** `stopped`: the line says Main is stopped and could not start (a refused launch), so it is a could_not_start notice, retried until it goes out. */
  /** `signIn`: signing in to Claude is what helps, so the chat on this Mac says so in its own words when no server is joined (local-lines.ts). */
  | { kind: 'sdk_line'; text: string; stopped?: true; signIn?: true }
  /** `unattended`: Main restarted after a crash and now waits for the owner (nobody may be at this computer). */
  | { kind: 'needs_you'; needs: MainNeedsYou; unattended?: boolean }
  /** Main is running again after a crash; `resumed`: it resumed the conversation (not a new one). */
  | { kind: 'restarted_after_crash'; resumed: boolean }
  /** `gaveUp`: a restart after a crash could not launch at all, MAIN_RESTART.cannot_launch_tries times. */
  | { kind: 'stopped'; reason: MainStopReason; gaveUp?: boolean }
  /** Another session holds Telegram, the bridge or the channel: nothing was started. */
  | { kind: 'blocked'; blockers: Blocker[]; afterCrash?: boolean; sdk?: boolean }
  /** One plain line for the owner that changes nothing (the extra lock stays on though config.json could not be read). */
  | { kind: 'lock_note'; text: string }

export type Notice = { notice: SupervisorNoticeT; title: string; body: string; phone: string | null }

const shq = (s: string) => (/^[A-Za-z0-9_./=:@-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`)

/** The command an owner types to see Main's screen, on the socket and config this supervisor uses. */
export const viewCommand = (socket: string, conf: string, session: string) =>
  `tmux -L ${shq(socket)} -f ${shq(conf)} -u attach-session -t ${shq(`=${session}`)}`

/** The agent's name as a banner may show it: no control characters or line breaks, at most 40 characters (the Mac's rule). */
export function cleanAgentName(name: string | null): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const n = (name ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  return n === '' ? 'Your agent' : n.length > 40 ? `${n.slice(0, 39)}…` : n
}

const DIALOG_NAMES: Record<string, string> = {
  trust: 'to say whether to trust a folder',
  mcp_consent: 'to approve a connected app',
  login: 'to sign in',
  dev_channels: 'to confirm a warning at start-up',
  unknown: 'to answer a question',
}

/** The only way to Main's own screen or state while its bridge may be down: the command, kept as the last line. */
const onTheComputer = (what: string, command: string) => `${what} run this on the computer Talos runs on:\n${command}`

/**
 * The notice for an event, or null when there is nothing to tell (the owner's own stop). `agent` is the agent's name from
 * config.json (cleaned here), `clock` the local HH:MM, `view` the command that opens Main's screen.
 */
export function noticeFor(e: MainEvent, agent: string | null, clock: string, view: string): Notice | null {
  const who = cleanAgentName(agent)
  if (e.kind === 'sdk_line' && e.stopped)
    return { notice: 'could_not_start', title: "Talos couldn't start", body: e.text, phone: e.text }
  if (e.kind === 'sdk_line') return { notice: 'restored', title: 'Talos', body: e.text, phone: e.text }
  if (e.kind === 'lock_note') return { notice: 'restored', title: 'Talos', body: e.text, phone: null }
  if (e.kind === 'restarted_after_crash')
    return {
      notice: 'restarted_after_crash',
      title: 'Talos',
      body: e.resumed ? `${who} restarted after a crash and resumed` : `${who} restarted after a crash`,
      phone: null,
    }
  if (e.kind === 'needs_you') {
    const n = e.needs
    const title = 'Talos needs you on this computer'
    // after an unattended restart the owner may be away: the phone is told too (the Mac's line), once per start
    const phone = e.unattended
      ? `${who} restarted after a crash and is waiting for you on the computer (${clock})`
      : null
    switch (n.kind) {
      case 'dialog':
        return {
          notice: 'needs_you',
          title,
          body: `${who} is waiting for you ${DIALOG_NAMES[n.dialog] ?? 'to answer a question'}. ${onTheComputer('To answer,', view)}`,
          phone,
        }
      case 'confirm_cold_start':
        return {
          notice: 'needs_you',
          title,
          body: `${who} is waiting for you to press Enter on its start-up warning. ${onTheComputer('To do that,', view)}`,
          phone,
        }
      case 'start_stalled':
        return {
          notice: 'needs_you',
          title,
          body: `${who} has not finished starting. ${onTheComputer('To see why,', view)}`,
          // row 12: a line in the thread, with no attach command. Main's bridge is what is not up, so no button can ride on it
          phone: `${who} hasn't finished starting after ${Math.max(1, Math.round(MAIN_START.stall_s / 60))} minutes. Talos left it as it is, so it needs a restart on the computer it runs on (${clock})`,
        }
      case 'stuck':
        return {
          notice: 'needs_you',
          title,
          body: `${who} is running but not answering. ${onTheComputer('To see why,', view)}`,
          // no thread line (#1786): the phone gets a stuck as `main_needs_you` (main-request.ts noteNeedsYou), and a line here would say it twice
          phone: null,
        }
      case 'bridge_not_live':
        return {
          notice: 'needs_you',
          title,
          body: `${who} is running but cannot reach your Talos app. ${onTheComputer('To see why,', 'talos-app supervise status')}`,
          phone: null,
        }
      case 'restart_not_confirmed':
        return {
          notice: 'needs_you',
          title,
          body: `Talos could not confirm that ${who} restarted. ${onTheComputer('To check,', view)}`,
          phone: null,
        }
      case 'usage_limit':
        // never "answer": some of the menu's options spend money, and Talos presses nothing there (usage-limit.ts)
        return {
          notice: 'needs_you',
          title,
          body: `${usageLimitWords({ ...n, kind: n.limit as LimitKind }, who, 'its screen')}\n${view}`,
          phone,
        }
    }
  }
  if (e.kind === 'blocked') {
    const first = e.blockers[0]
    const body = first ? blockerText(first, e.sdk) : 'Another Claude session is already connected to Talos'
    return {
      notice: 'start_blocked',
      title: 'Another Claude session is in the way',
      body,
      // a restart after a crash that cannot go on: nobody may be at this computer
      phone: e.sdk
        ? body
        : e.afterCrash
          ? `${who} crashed, and Talos could not restart it because another Claude session is in the way (${clock})`
          : null,
    }
  }
  if (e.kind === 'stopped') {
    switch (e.reason) {
      case 'crash_loop':
        return {
          notice: 'crash_loop',
          title: 'Talos stopped restarting',
          body: `${who} kept crashing, so Talos stopped restarting it. ${onTheComputer('To start it again,', 'talos-app supervise start')}`,
          // the Mac app says the same (CrashPost.stoppedInARow)
          phone:
            superviseHost.platform === 'darwin'
              ? 'Your agent stopped several times in a row. Open Talos on your Mac to start it again.'
              : `${who}'s session stopped restarting at ${clock}`,
        }
      case 'clean_exit_loop':
        return {
          notice: 'crash_loop',
          title: 'Talos stopped restarting',
          body: `${who} kept closing by itself (more than 10 times in an hour), so Talos stopped it. ${onTheComputer('To start it again,', 'talos-app supervise start')}`,
          phone: `${who} kept closing, so Talos stopped it at ${clock}. Check the agent on the computer it runs on.`,
        }
      case 'resume_missing':
        return {
          notice: 'resume_failed',
          title: "The last conversation can't be resumed",
          body: `${who}'s last conversation could not be opened again, so Talos stopped and changed nothing. ${onTheComputer('To see why,', 'talos-app supervise status')}`,
          phone: `${who}'s last conversation can't be resumed, so Talos stopped it and changed nothing. Start a new conversation on the computer it runs on (${clock})`,
        }
      case 'start_failed':
        if (e.gaveUp)
          return {
            notice: 'could_not_start',
            title: "Talos couldn't restart",
            body: `${who} stopped and could not be started again, so Talos gave up. ${onTheComputer('To see why,', 'talos-app supervise status')}`,
            phone: `${who} stopped at ${clock}. Talos couldn’t restart it. Check the agent on the computer it runs on.`,
          }
        return {
          notice: 'could_not_start',
          title: "Talos couldn't start",
          body: `${who} could not start. ${onTheComputer('To see why,', 'talos-app supervise status')}`,
          phone: `Talos couldn’t start ${who} (${clock}). Check the reason on the computer it runs on.`,
        }
      case 'crashed_no_auto_restart':
        return {
          notice: 'crashed_no_auto_restart',
          title: 'Talos crashed',
          body: `${who} crashed, and restarting by itself is turned off. ${onTheComputer('To start it,', 'talos-app supervise start')}`,
          phone: null,
        }
      case 'no_notice':
        return {
          notice: 'confirm_failed',
          title: 'Talos stopped',
          body: `Talos could not confirm the restart in time, so ${who} is stopped. ${onTheComputer('To start it,', 'talos-app supervise start')}`,
          phone: null,
        }
      case 'user':
        return null
    }
  }
  return null
}

/** config.json's agent name and default thread (where the phone line goes). */
export function readAppConfig(raw: unknown): { agentName: string | null; defaultThread: string | null } {
  const o = (raw ?? {}) as { agent?: { name?: unknown }; default_thread?: unknown }
  return {
    agentName: typeof o.agent?.name === 'string' ? o.agent.name : null,
    defaultThread: typeof o.default_thread === 'string' ? o.default_thread : null,
  }
}

/** The system thread every config.json has; the phone line's thread when the default one is unknown. */
export const NOTICE_FALLBACK_THREAD = 'inbox'

/**
 * The phone line's thread: the default one, or the inbox when config.json names none or cannot be read (a damaged
 * config.json is one of the things that stops Main, and must still be heard).
 */
export function phoneThread(app: { defaultThread: string | null }): string {
  const t = app.defaultThread
  return t !== null && ThreadId.safeParse(t).success ? t : NOTICE_FALLBACK_THREAD
}

/** The notices that say Main is stopped: kept in the outbox's one stop slot, and dropped once Main runs. */
const STOP_NOTICES: ReadonlySet<SupervisorNoticeT> = new Set([
  'could_not_start',
  'crash_loop',
  'resume_failed',
  'start_blocked',
])

/** Whether Main runs now, by the supervisor's own status file (false when it cannot be read). */
function statusSaysRunning(home: string): boolean {
  try {
    return (
      (JSON.parse(readFileSync(join(home, SUPERVISOR_FILES.status), 'utf8')) as { phase?: unknown }).phase === 'running'
    )
  } catch {
    return false
  }
}

/**
 * The supervisor's way to tell the owner about Main (cli.ts runSupervisor): a line to the phone, built once and tried again
 * until it goes out (notice-outbox.ts). Never waits.
 */
export function ownerTeller(o: {
  home: string
  /** The command that shows Main's pane, for the notice. */
  view: string
  audit: (e: string, f?: Record<string, string>) => void
  /** Time (default the real clock): the HH:MM in a line, the notice rate limit and the retries. */
  clock?: Clock
  /** Posts the phone line's frame (default: signed in this process with the bridge key, system-post.ts; with no server, kept for the local chat). */
  postFrame?: (frame: ReturnType<typeof systemRowFrame>) => Promise<unknown>
  /** Whether Main runs now (default: the supervisor status file says phase running). */
  mainRunning?: () => boolean
}): (e: MainEvent) => void {
  const clock = o.clock ?? realClock
  const env = () => ({ ...processEnv(), TALOS_APP_HOME: o.home })
  const outbox = noticeOutbox<ReturnType<typeof systemRowFrame>>({
    clock,
    // a system row, signed with the bridge key in this process: never through a command an agent could run too
    post:
      o.postFrame ??
      (async (frame) => {
        // one or the other, never both: a server joined later shows no line twice
        if (noServer(env())) keepLocalLine(env(), frame.message)
        else await postSystemFrame(env(), frame)
      }),
    mainRunning: o.mainRunning ?? (() => statusSaysRunning(o.home)),
    audit: o.audit,
  })
  return (e: MainEvent) => {
    let app = readAppConfig(undefined)
    try {
      app = readAppConfig(JSON.parse(readFileSync(join(o.home, 'config.json'), 'utf8')))
    } catch {
      // no config.json yet: the defaults
    }
    const nowMs = clock.now()
    const now = new Date(nowMs)
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const n = noticeFor(e, app.agentName, hhmm, o.view)
    if (!n) return
    if (n.phone) {
      const thread = phoneThread(app)
      try {
        const text = e.kind === 'sdk_line' && e.signIn && noServer(env()) ? SIGN_IN_HERE_LINE : n.phone
        const frame = systemRowFrame(thread, text, nowMs)
        outbox.send({ bound: STOP_NOTICES.has(n.notice) ? 'stop' : 'info', thread, text, frame })
      } catch (err) {
        o.audit('post', { ok: '0', error: (err as Error).message })
      }
    }
  }
}
