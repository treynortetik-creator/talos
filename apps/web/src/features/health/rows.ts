// The pure part of Settings -> Health: GET /api/status in, rows / notes / banner out. Times are
// read against the status' own `at`, never the browser's clock, so a row never disagrees with the server that wrote it.
// (The "External check" row is dropped: the hourly external check is not built, owner 2026-10-29.)
import {
  DISK_LOW_BYTES,
  DISK_RECOVERED_BYTES,
  type HealthStatusT,
  type Host,
  type WorkerStatusItemT,
} from '@talos-app/protocol'
import { relativeTime, timeLabel } from '../../lib/format.ts'
import { computerLabel, hostSteps, placeWords, startStep } from '../../lib/hostWords.ts'
import { onOwnServer } from '../../lib/ownServer.ts'
import { COPY } from '../schedules/constants.ts'

export type Tone = 'ok' | 'warn' | 'bad' | 'idle'
export type HealthRow = {
  id: 'relay' | 'bridge' | 'mod' | 'account' | 'claude' | 'disk' | 'scheduler' | 'voice' | 'alerts' | `typing:${string}`
  label: string
  tone: Tone
  detail: string
}

/** The Mac counts as "really gone" in red after this long. */
export const RED_AFTER_MS = 12 * 3600_000

const agoAt = (iso: string | null, nowMs: number) => {
  const r = relativeTime(iso, nowMs)
  return r === 'now' || r === '' ? 'just now' : `${r} ago`
}

/** "12.4 GB" / "850 MB": whole numbers under 1 GB, one decimal above. Never rounds a low disk up into a comfortable one. */
export function formatFree(bytes: number): string {
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${(Math.floor(gb * 10) / 10).toFixed(1)} GB`
  return `${Math.floor(bytes / 1024 ** 2)} MB`
}

/**
 * One row per thread Talos cannot type into (the deaf-thread alarm, `workers.status` item `deaf`): how long, and how many keys it
 * refused this hour. Nothing for a thread that is fine, and nothing when the status says nothing (an older Mac).
 */
export function typingRows(
  items: readonly WorkerStatusItemT[] | undefined,
  nameOf: (id: string) => string,
): HealthRow[] {
  return (items ?? []).flatMap((i): HealthRow[] =>
    i.deaf
      ? [
          {
            id: `typing:${i.thread_id}`,
            label: nameOf(i.thread_id),
            tone: 'warn',
            detail: `It can't read your messages (${i.deaf.minutes} min). Talos restarts it by itself when it stays stuck. You can also open the thread and tap Restart. It keeps its conversation.`,
          },
        ]
      : [],
  )
}

type MacRowsExtra = {
  scheduler: { state: string | null; behind?: string | undefined } | undefined
  agentAway?: boolean
  ownMac?: boolean
}

export function healthRows(s: HealthStatusT, extra: MacRowsExtra & { host?: Host | null }): HealthRow[] {
  // the Mac's words (the default) or another host's (lib/hostWords.ts)
  const host = extra.host === undefined ? 'mac' : extra.host
  return host === 'mac'
    ? macHealthRows(s, extra, host)
    : macHealthRows(s, extra, host).map((r) => ({
        ...r,
        label: r.id === 'bridge' ? 'Talos on your computer' : r.id === 'disk' ? `${computerLabel(host)} disk` : r.label,
        detail: placeWords(r.detail, host),
      }))
}

/** The next step for a Mac that is not connected. None for a refused key: that has its own message (macMessage). */
function bridgeStep(s: HealthStatusT, away: { agentAway?: boolean; ownMac?: boolean }, host: Host | null): string {
  if (s.bridge.auth_refused_at) return ''
  const since = s.bridge.down_since ?? s.bridge.last_seen
  if (since === null) return ` · ${startStep(host)}`
  if (away.agentAway) return ' · If it does not come back in a minute, restart it.'
  if (s.bridge.superseded)
    return ' · Talos on another computer took its place. Your Mac usually comes back on its own within a minute or two. If not, tell the person who helps you with Talos.'
  if (Date.parse(s.at) - Date.parse(since) <= MAC_GONE_MS)
    return ' · It usually comes back on its own within a few minutes.'
  return ` · ${away.ownMac ? startStep(host) : 'Wake the Mac and open Talos on it.'}`
}

/** The scheduler's state in plain words, with what to do. The Schedules screen has the steps for each problem. */
const SCHEDULER_WORDS: Record<string, string> = {
  degraded: 'Something needs a look. Open Schedules to see what to do.',
  stuck: 'Your jobs may not run. Open Schedules to see what to do.',
  paused: 'Paused, so no job runs on its own. Open Schedules and press Resume.',
  not_installed: COPY.schedulerNotFinished,
  unsupported: COPY.schedulerOld,
  off: `${COPY.turnedOff} Open Schedules to see how to turn them back on.`,
  error: "It didn't answer in time. Open Schedules to try again.",
}

/** `agentAway`: the Mac is on and only the agent is disconnected (agentAway.tsx), so no row calls the Mac offline. */
function macHealthRows(s: HealthStatusT, extra: MacRowsExtra, host: Host | null): HealthRow[] {
  const now = Date.parse(s.at)
  const rows: HealthRow[] = []

  // Relay
  const full = s.relay_problems.includes('storage_full')
  const storageHelp =
    typeof location !== 'undefined' && location.hostname.endsWith('.up.railway.app')
      ? "At Railway, open the server's disk (Volume) and make it bigger. This needs the Hobby plan or higher."
      : 'Make its storage bigger, or free up space on the Mac if it runs there.'
  const since = `up since ${timeLabel(s.relay.up_since, now)}`
  rows.push({
    id: 'relay',
    label: 'Talos server',
    tone: full ? 'bad' : 'ok',
    // timeLabel names the day for a time before today: "up since 2:02 PM" today, "up since Sep 29, 2:02 PM" a month ago
    detail: full ? `Storage is nearly full, and a full server takes no new files. ${storageHelp} · ${since}` : since,
  })

  // Mac bridge
  if (s.bridge.online) {
    rows.push({ id: 'bridge', label: 'Talos on your Mac', tone: 'ok', detail: 'connected · seen just now' })
  } else {
    const since = s.bridge.down_since ?? s.bridge.last_seen
    const red = since !== null && now - Date.parse(since) > RED_AFTER_MS
    rows.push({
      id: 'bridge',
      label: 'Talos on your Mac',
      tone: red ? 'bad' : 'warn',
      detail: `${
        since
          ? `${extra.agentAway ? 'agent disconnected' : extra.ownMac ? 'not connected' : 'offline'} since ${timeLabel(since, now)}`
          : 'not connected yet'
      }${bridgeStep(s, extra, host)}`,
    })
  }

  // The plugin's own reports. `absent` also means none is expected (SDK Main), so it never says one is missing.
  let modTone: Tone
  let modDetail: string
  switch (s.mod.state) {
    case 'alive':
      modTone = 'ok'
      modDetail = `OK · heard ${agoAt(s.mod.last_seen, now)}`
      break
    case 'quiet':
      modTone = 'warn'
      modDetail = `no answer lately${s.mod.last_seen ? ` · last heard ${agoAt(s.mod.last_seen, now)}` : ''} · ${hostSteps(host).modQuiet}`
      break
    case 'absent':
      modTone = 'idle'
      modDetail = 'Not in use'
      break
    default:
      modTone = 'idle'
      modDetail = extra.agentAway
        ? 'Unknown while the agent is disconnected'
        : extra.ownMac
          ? 'Unknown until Talos on this Mac reconnects'
          : 'Unknown while your Mac is offline'
  }
  rows.push({ id: 'mod', label: 'Link to your agent', tone: modTone, detail: modDetail })

  // Mac disk: only from a live bridge that reports it (an older bridge sends nothing, and an offline Mac's last number is
  // history). Red below the line the push uses, amber until it is clearly back above it.
  const free = s.beat?.disk_free_bytes
  if (s.bridge.online && free !== undefined) {
    const low = free < DISK_LOW_BYTES
    const tight = free < DISK_RECOVERED_BYTES
    rows.push({
      id: 'disk',
      label: 'Mac disk',
      tone: low ? 'bad' : tight ? 'warn' : 'ok',
      detail: tight
        ? `${low ? 'nearly full' : 'getting full'} · ${formatFree(free)} free · Delete files you don't need on your Mac, then empty its Trash.`
        : `${formatFree(free)} free`,
    })
  }

  // Read aloud: which voice it uses now (a bridge that reports it); never a problem, a Mac always has the built-in voice
  const engine = s.beat?.tts_engine
  if (s.bridge.online && engine)
    rows.push({ id: 'voice', label: 'Read aloud', tone: 'ok', detail: VOICE_ENGINE_WORDS[engine] ?? engine })

  // Claude account: the plan label ("Claude Max Subscription"), or the one sentence on why Talos won't start on this account
  // (a bridge that reports it; SDK Main only). Usage windows are not shown here: no usage data reaches the web yet.
  const account = s.beat?.account
  if (s.bridge.online && account && (account.problem || account.plan_label))
    rows.push(
      account.problem
        ? { id: 'account', label: 'Claude account', tone: 'bad', detail: account.problem }
        : { id: 'account', label: 'Claude account', tone: 'ok', detail: account.plan_label ?? '' },
    )

  // Claude install: the owner pressed "Install Claude" on the computer (`talos-app claude install`). The phone only shows it:
  // the sentence while it runs (the computer's own name for itself, via placeWords), and Talos's own reason when it failed.
  const install = s.beat?.claude_install
  if (s.bridge.online && install) {
    if (install.phase === 'failed')
      rows.push({
        id: 'claude',
        label: 'Claude',
        tone: 'bad',
        detail: `${install.reason ?? 'The install did not finish.'} Open Talos on your Mac and try the install again.`,
      })
    else if (install.phase !== 'done')
      rows.push({
        id: 'claude',
        label: 'Claude',
        tone: 'warn',
        detail: 'Installing Claude on your Mac… This can take a few minutes. You only need to wait.',
      })
  }

  // Scheduler (the cached schedule.status, when schedules/1 is on)
  if (extra.scheduler) {
    const st = extra.scheduler.state
    const tone: Tone = st === null ? 'idle' : st === 'ok' ? 'ok' : st === 'paused' || st === 'off' ? 'warn' : 'bad'
    const word = st === null ? 'not checked yet' : (SCHEDULER_WORDS[st] ?? st)
    // a scheduler that is only behind says that, and its Update button or steps stand under the list (HealthScreen)
    const behind = extra.scheduler.behind
    rows.push({
      id: 'scheduler',
      label: 'Scheduler',
      tone,
      detail: !behind ? word : `${st === 'degraded' ? '' : `${word} · `}${behind} What to do is below this list.`,
    })
  }

  if (onOwnServer()) return rows // no phone reaches it, so there are no phone alerts to speak of
  // Phone alerts
  if (s.relay_problems.includes('no_alert_path')) {
    rows.push({ id: 'alerts', label: 'Phone alerts', tone: 'bad', detail: NOBODY })
  } else {
    const parts: string[] = []
    if (s.push.subscriptions > 0) parts.push('push on this device')
    if (s.ntfy) parts.push('backup alerts on')
    const failed =
      s.push.last_error_at !== null &&
      (s.push.last_ok_at === null || Date.parse(s.push.last_error_at) > Date.parse(s.push.last_ok_at))
    rows.push({
      id: 'alerts',
      label: 'Phone alerts',
      tone: failed ? 'warn' : 'ok',
      detail: failed
        ? `The last alert didn't go through (${agoAt(s.push.last_error_at, now)}). On your phone, turn notifications off and on again, then send a test alert.`
        : parts.join(' · '),
    })
  }
  return rows
}

/** The voice read aloud uses, in the owner's words. */
const VOICE_ENGINE_WORDS: Record<string, string> = {
  command: 'your own voice command',
  local: 'Voice on your Mac',
  say: 'the built-in Mac voice',
}

/** The two things the Mac's beat can say that are not a problem with a row. */
export function healthNotes(s: HealthStatusT, host: Host | null = 'mac'): Array<{ text: string; why: string }> {
  const out: Array<{ text: string; why: string }> = []
  const add = (text: string, why: string) => out.push({ text: placeWords(text, host), why: placeWords(why, host) })
  if (s.beat?.tts === false)
    add("Voice replies aren't set up on your Mac", 'Voice replies need a TTS command on your Mac.')
  if (s.beat?.sqlite?.fts5 === false)
    add("Search and the memory browser don't work on this Mac", "This Mac's SQLite has no FTS5.")
  return out
}

/** The ways the Mac can be a problem. One banner per state, wherever it shows (Home banners, the thread screens). */
export type MacState = 'dropped' | 'asleep' | 'key_refused' | 'mod_quiet' | 'superseded' | 'never'
export type MacMessage = {
  kind: MacState /** What happened, in plain words. */
  cause: string /** What to do about it. */
  next: string
}

/** The Mac counts as gone (asleep, or its session stopped) after this long offline: the relay's BRIDGE_GONE_MS. */
export const MAC_GONE_MS = 5 * 60_000

const lastSeenNote = (lastSeen: string | null | undefined, nowMs: number) => (lastSeen ? agoAt(lastSeen, nowMs) : null)

/** Why a Mac that has been gone for minutes is offline; it opens the next step, so the cause fits a phone's banner. */
const WHY_ASLEEP = 'It is probably asleep or has no internet, or your agent has stopped.'

/** The one place the Mac-problem wording lives. Each state says what happened and what to do, with no jargon. */
export function macMessage(
  kind: MacState,
  ctx: {
    lastSeen?: string | null
    nowMs?: number
    bufferDays?: number | undefined
    host?: Host | null
    /** True only in the Mac app's own window. */
    ownMac?: boolean
  } = {},
): MacMessage {
  // the Mac's words (the default); another host gets the place words, and its own steps where a command is named
  const host = ctx.host === undefined ? 'mac' : ctx.host
  const m = (ctx.ownMac && ownMacWords(kind, ctx)) || macWords(kind, ctx)
  if (host === 'mac') return m
  const steps = hostSteps(host)
  const days = daysWords(ctx.bufferDays)
  const next =
    kind === 'never'
      ? startStep(host)
      : kind === 'asleep'
        ? `${WHY_ASLEEP} ${steps.asleep(days)}`
        : kind === 'key_refused'
          ? steps.keyFix
          : kind === 'superseded'
            ? steps.superseded
            : kind === 'mod_quiet'
              ? steps.modQuiet
              : placeWords(m.next, host)
  return { kind, cause: placeWords(m.cause, host), next }
}

/**
 * The Mac app's own window: the owner is sitting at this Mac, so it is never called offline or asleep there. These states are only
 * read while the window's own link is up, so none of them says the internet is down: it says what follows if it is. Null: the usual
 * words are true there too.
 */
function ownMacWords(
  kind: MacState,
  ctx: { lastSeen?: string | null; nowMs?: number; bufferDays?: number | undefined },
): MacMessage | null {
  const seen = lastSeenNote(ctx.lastSeen, ctx.nowMs ?? Date.now())
  const wait = `Your messages wait on the server for up to ${daysWords(ctx.bufferDays)}.`
  switch (kind) {
    case 'dropped':
      return {
        kind,
        cause: `Talos on this Mac lost its connection to your server${seen ? ` ${seen}` : ''}.`,
        next: `It usually comes back on its own within a few minutes. ${IF_NO_INTERNET} ${wait}`,
      }
    case 'asleep':
      return {
        kind,
        cause: `Talos on this Mac is not connected to your server${seen ? ` (last seen ${seen})` : ''}. Your agent has probably stopped.`,
        next: `${startStep('mac')} ${wait}`,
      }
    case 'key_refused':
      return {
        kind,
        cause: "This Mac can't connect: your Talos server doesn't recognize it.",
        next: hostSteps('mac').keyFix,
      }
    default:
      return null
  }
}

const IF_NO_INTERNET = "If this Mac's internet is down, your agent can't reach Claude or your phone either."

/**
 * The Mac app's own window with its own link down. `no_network`: macOS itself reports no network, the one time the internet is known
 * to be down. `no_server`: only the server is known not to answer; the internet may be fine.
 */
export const OWN_LINK_DOWN = {
  no_network: {
    cause: 'This Mac has no internet connection.',
    next: "Your agent can't reach Claude or your phone until it's back. You can still read recent messages. What you send here waits on this Mac and goes out then. Check this Mac's Wi-Fi or network cable.",
  },
  no_server: {
    cause: "This Mac can't reach your server.",
    next: `${IF_NO_INTERNET} You can still read recent messages. What you send here waits on this Mac and goes out when the server answers.`,
  },
  /** The server is the one inside the Mac app: the internet has no part in it. */
  own_server: {
    cause: "Talos isn't connected right now.",
    next: 'It usually comes back by itself within a minute. If not, quit and open Talos.',
  },
} as const

const daysWords = (days: number | undefined) => (days === undefined ? '7 days' : days === 1 ? '1 day' : `${days} days`)

function macWords(
  kind: MacState,
  ctx: { lastSeen?: string | null; nowMs?: number; bufferDays?: number | undefined },
): MacMessage {
  const days = daysWords(ctx.bufferDays)
  const seen = lastSeenNote(ctx.lastSeen, ctx.nowMs ?? Date.now())
  const offline = `Your Mac is offline.${seen ? ` Last seen ${seen}.` : ''}`
  switch (kind) {
    case 'dropped':
      return {
        kind,
        cause: offline,
        next: `Its connection to the server just dropped. It usually comes back on its own within a few minutes. Your messages wait on the server for up to ${days}.`,
      }
    case 'asleep':
      return {
        kind,
        cause: offline,
        next: `${WHY_ASLEEP} ${hostSteps('mac').asleep(days)}`,
      }
    case 'never':
      return {
        kind,
        cause: 'Not connected yet: Talos on your Mac has not connected to your server.',
        next: startStep('mac'),
      }
    case 'key_refused':
      return {
        kind,
        cause: "Your Mac can't connect: your Talos server doesn't recognize it.",
        next: hostSteps('mac').keyFix,
      }
    case 'superseded':
      return {
        kind,
        cause: `Talos on another computer took your Mac's place${seen ? ` (last seen ${seen})` : ''}, and that computer has gone too.`,
        next: hostSteps('mac').superseded,
      }
    case 'mod_quiet':
      return {
        kind,
        cause: 'Your agent may have stopped.',
        next: hostSteps('mac').modQuiet,
      }
  }
}

/**
 * Offline from the live presence frame (no status needed): replaced by another bridge, just dropped, or gone long enough to be
 * asleep / stopped. Null while the Mac is online.
 */
export function presenceMacState(
  online: boolean,
  lastSeen: string | null,
  nowMs: number,
  superseded = false,
): 'dropped' | 'asleep' | 'superseded' | 'never' | null {
  if (online) return null
  if (superseded) return 'superseded'
  if (lastSeen === null) return 'never' // the server has never heard this Mac: nothing was running to be asleep
  const seen = lastSeen ? Date.parse(lastSeen) : Number.NaN
  return Number.isFinite(seen) && nowMs - seen <= MAC_GONE_MS ? 'dropped' : 'asleep'
}

export type HealthBannerInfo = {
  kind: 'mod_quiet' | 'bridge_offline' | 'key_refused'
  /** The cause line. */
  text: string
  /** What to do. */
  next: string
}

/**
 * Home banner: `mod_quiet` always; `key_refused` always (a refused key is not a closed lid); `bridge_offline` only
 * outside the quiet window (a closed lid at night is normal). A Mac that just dropped is the presence banner's.
 */
export function bannerFor(
  s: HealthStatusT,
  inQuietWindow: boolean,
  nowMs: number = Date.parse(s.at),
  host: Host | null = 'mac',
  ownMac = false,
): HealthBannerInfo | null {
  const pick = (kind: HealthBannerInfo['kind'], state: MacState): HealthBannerInfo => {
    const m = macMessage(state, {
      lastSeen: s.bridge.last_seen,
      nowMs,
      bufferDays: s.limits?.buffer_days,
      host,
      ownMac,
    })
    return { kind, text: m.cause, next: m.next }
  }
  if (!s.bridge.online && s.bridge.auth_refused_at) return pick('key_refused', 'key_refused')
  if (s.mac_problems.includes('mod_quiet')) return pick('mod_quiet', 'mod_quiet')
  if (s.mac_problems.includes('bridge_offline') && !inQuietWindow)
    return pick('bridge_offline', s.bridge.superseded ? 'superseded' : s.bridge.last_seen === null ? 'never' : 'asleep')
  return null
}

export const NOBODY = 'No device gets alerts yet. Turn on notifications on your phone.'

type TestBody = { push?: { sent: number; ok: number }; ntfy?: string } | undefined

/** What the test button may claim. It never says "sent" unless something was accepted (or the relay predates the report). */
export function testOutcome(body: TestBody, noAlertPath: boolean): { kind: 'sent' | 'failed'; text: string } {
  if (!body) {
    // an older relay answers 204 with no report: trust the screen's own "nobody can be alerted"
    return noAlertPath
      ? { kind: 'failed', text: NOBODY }
      : { kind: 'sent', text: 'Test alert sent. It should arrive in a few seconds.' }
  }
  const pushOk = (body.push?.ok ?? 0) > 0
  const ntfyOk = body.ntfy === 'sent'
  if (pushOk || ntfyOk) {
    return { kind: 'sent', text: 'Test alert sent. It should arrive in a few seconds.' }
  }
  if ((body.push?.sent ?? 0) === 0 && body.ntfy !== 'failed') return { kind: 'failed', text: NOBODY }
  if ((body.push?.sent ?? 0) === 0)
    return { kind: 'failed', text: "The backup alert didn't go through. Turn on notifications on your phone." }
  return {
    kind: 'failed',
    text: "The test alert didn't go through. On your phone, turn notifications off and on again, then send another test.",
  }
}
