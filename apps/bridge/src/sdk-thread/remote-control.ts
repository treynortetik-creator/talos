// Remote Control for a chat on the SDK. A terminal has the command `/remote-control` and the start flag; on the SDK neither does anything, and
// only the SDK's own call turns it on, for the process that runs now. So the owner's choice is kept in the chat's own folder in the Talos home
// (`workers/<chat>/remote-control.json`, which no session can write; it goes with a deleted thread), and every start makes the call again.
// A start flag counts as the choice until the owner says something else. What fails never holds the session: it is tried again later.
// "Off" always wins: the bridge saves it the moment it is typed, and a failed "off" is tried until it works.
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { oneLine, SDK_ONLY_COMMAND } from '@talos-app/protocol'
import { readJsonFile, writeJsonAtomic } from '../fsutil.ts'
import { machineName } from '../owner-words.ts'
import { redact } from '../redact.ts'
import { workerDir } from '../worker/nonce.ts'
import type { Clock, SdkMessage, SdkQuery } from './port.ts'
import { bounded, TimedOut } from './runner-util.ts'
import type { SlashAnswer } from './slash.ts'

/** Main's folder under `workers/` (its live record is there too). */
export const MAIN_CHAT = '_main'
const CALL_MS = 15_000 // under Main's 20 s for a typed command's whole answer
/** The waits before the next tries; the last one is kept to, since a chat that is not put to sleep may not start again for weeks. */
export const REMOTE_RETRY_MS: readonly number[] = [10_000, 60_000, 5 * 60_000, 30 * 60_000]

/** How often a connected chat looks whether the bridge saved an "off" its session never got. */
const LOOK_MS = 10_000

/** `at`: when an "off" was typed, so that an "on" typed before it and read after it does not undo it. */
type Choice = { on: boolean; name?: string; at?: number }
const fileOf = (home: string, chat: string) => join(workerDir(home, chat), 'remote-control.json')

/** The name a session can be given: one line, no more than a title. */
const clean = (name: unknown): string | undefined => oneLine(name, 80)?.trim() || undefined

function readChoice(home: string, chat: string): Choice | undefined {
  const o = readJsonFile<Partial<Choice>>(fileOf(home, chat))
  if (typeof o?.on !== 'boolean') return undefined
  const name = clean(o.name)
  return { on: o.on, ...(name ? { name } : {}), ...(typeof o.at === 'number' ? { at: o.at } : {}) }
}

const keepChoice = (home: string, chat: string, c: Choice) => writeJsonAtomic(fileOf(home, chat), c, 0o600)

/** The words after `/remote-control` that turn it off; anything else is a name. */
export const isRemoteOff = (args: string): boolean => /^\s*(off(\s|$)|(stop|end|disable)\s*$)/i.test(args)

/** The same for a whole typed line. */
export const isRemoteOffLine = (line: string): boolean => {
  const [command, ...rest] = line.trim().split(/\s+/)
  return command === `/${SDK_ONLY_COMMAND}` && isRemoteOff(rest.join(' '))
}

/** The owner's "off", saved by the bridge before the session hears of it (atomic, as the session's host writes it). False: not saved. */
export function saveRemoteOff(home: string, chat: string, at: number): boolean {
  try {
    keepChoice(home, chat, { on: false, at })
    return true
  } catch {
    return false
  }
}

/** Did the owner turn it on for this chat (with the command; a start flag is not known here)? */
export const remoteChosen = (home: string, chat: string): boolean => readChoice(home, chat)?.on === true

/** Did the owner turn it off for this chat, with no "on" since? */
export const remoteIsOff = (home: string, chat: string): boolean => readChoice(home, chat)?.on === false

/** The start flag's words in `args`, as one `--remote-control[=name]`, or none. */
export function remoteFlag(args: readonly string[]): string[] {
  const i = args.findLastIndex((a) => /^--(remote-control|rc)(=|$)/.test(a))
  if (i < 0) return []
  const a = args[i] as string
  const next = args[i + 1]
  const name = a.includes('=') ? a.slice(a.indexOf('=') + 1) : next?.startsWith('-') ? '' : (next ?? '')
  return [name ? `--remote-control=${name}` : '--remote-control']
}

/** Remote Control of one chat's session: what is wanted, and the call for the query that runs now. */
export class RemoteControl {
  private q: SdkQuery | null = null
  private timer: unknown = null
  private tries = 0
  /** The owner has heard that an "off" did not work: it is said once. */
  private told = false
  /** Counts what was asked of the session: only the newest call's answer counts. */
  private calls = 0
  /** The call before, which ends in its own time: the next one waits for it, so they are carried out in order. */
  private busy: Promise<unknown> | undefined
  /** The name the session was last turned on under, whatever it answered; undefined: none, or turned off since. */
  private asked: string | undefined
  private flag: Choice | undefined
  private usual: string
  /** The name it is connected with now; undefined: it is not. */
  private live: { name: string; url?: string } | undefined

  constructor(
    private readonly d: {
      home: () => string
      chat: string
      clock: Clock
      audit: (event: string, fields?: Record<string, string>) => void
      /** A line to the owner in this chat. */
      say?: (text: string) => void
    },
  ) {
    // every computer has a Main, and a person's other devices list them side by side
    this.usual =
      d.chat === MAIN_CHAT ? `talos-main on ${machineName(hostname().replace(/\.local$/, ''))}` : `talos-${d.chat}`
  }

  private want(): Choice {
    return readChoice(this.d.home(), this.d.chat) ?? this.flag ?? { on: false }
  }

  /** Before a start: takes the start flag out of the options (the SDK passes it on to no effect) and notes the session's own name. */
  prepare(options: Options): void {
    const extra = options.extraArgs
    this.flag = undefined
    if (typeof extra?.name === 'string') this.usual = extra.name
    if (!extra || !('remote-control' in extra)) return
    const name = clean(extra['remote-control'])
    this.flag = { on: true, ...(name ? { name } : {}) }
    delete extra['remote-control']
  }

  /** Is it wanted: such a session is not put to sleep, since nothing from outside reaches one that sleeps. */
  get wanted(): boolean {
    return this.want().on
  }

  /** `q` is up. */
  started(q: SdkQuery): void {
    this.ended()
    this.q = q
    if (this.want().on) void this.connect(q)
  }

  /** The session's process is gone, or on its way out. */
  ended(): void {
    this.q = null
    this.live = undefined
    this.busy = undefined
    this.asked = undefined
    this.tries = 0
    this.told = false
    this.stopTimer()
  }

  /** The line can also break later: Claude Code then says so and has stopped trying by itself. */
  message(m: SdkMessage): void {
    if (m.type !== 'system' || m.subtype !== 'bridge_state' || !this.q || !this.live) return
    const { state, detail } = m as { state?: unknown; detail?: unknown }
    if (state !== 'failed') return
    this.live = undefined
    this.failed(this.q, detail)
  }

  private stopTimer(): void {
    if (this.timer !== null) this.d.clock.clearTimeout(this.timer)
    this.timer = null
  }

  /** Turns it on under the name that is wanted now. False: not on (tried again later, or "off" or a newer call came meanwhile). */
  private async connect(q: SdkQuery): Promise<boolean> {
    this.stopTimer()
    const mine = ++this.calls
    const name = this.want().name ?? this.usual
    const before = this.busy
    this.live = undefined
    const current = () => this.q === q && this.calls === mine
    const call = async () => {
      if (!q.enableRemoteControl) throw new Error('this session has no Remote Control')
      await before
      // on under another name: nothing says that a second "on" renames it
      if (current() && this.asked !== undefined && this.asked !== name) await q.enableRemoteControl(false)
      if (!current()) return undefined
      if (!this.want().on) return void (await this.turnOff(q)) // the bridge saved an "off" meanwhile
      this.asked = name
      const r = (await q.enableRemoteControl(true, name)) as { session_url?: unknown }
      // "off" came while this was on its way, and can have been carried out first
      if (this.q === q && !this.want().on) await this.turnOff(q)
      return r
    }
    try {
      const done = bounded(this.d.clock, call(), CALL_MS)
      this.busy = done.catch(() => undefined)
      const r = await done
      if (!current() || !this.want().on) return false
      const url = typeof r?.session_url === 'string' ? r.session_url : ''
      this.live = { name, ...(/^https:\/\/claude\.ai\/[\w./?=&-]+$/.test(url) ? { url } : {}) }
      this.d.audit('remote_control_on', { chat: this.d.chat })
      this.later(q, LOOK_MS)
      return true
    } catch (e) {
      if (current()) this.failed(q, e instanceof TimedOut ? 'no answer in time' : (e as Error)?.message)
      return false
    }
  }

  /**
   * Turns it off for `q`. A failure is tried again until it works, an "on" comes or the session ends.
   * `answered`: the caller's own answer says that it failed.
   */
  private turnOff(q: SdkQuery, answered = false): Promise<boolean> {
    this.live = undefined
    const call = async () => {
      try {
        if (q.enableRemoteControl) await bounded(this.d.clock, q.enableRemoteControl(false), CALL_MS)
        if (this.q === q && !this.want().on) {
          this.asked = undefined
          this.told = false
          this.stopTimer()
        }
        return true
      } catch {
        if (this.q !== q || this.want().on) return false
        if (!this.told) {
          this.tries = 0
          if (!answered) this.d.say?.(REMOTE_WORDS.offLater)
        }
        this.told = true
        this.retry(q, 'remote_control_off_failed')
        return false
      }
    }
    const done = call()
    this.busy = Promise.all([this.busy, done]) // an "on" typed now goes after this
    return done
  }

  private failed(q: SdkQuery, why: unknown): void {
    this.retry(q, 'remote_control_failed', { why: redact(oneLine(String(why ?? 'no reason given'), 200) ?? '') })
  }

  private retry(q: SdkQuery, event: string, fields: Record<string, string> = {}): void {
    const last = REMOTE_RETRY_MS.length - 1
    const wait = REMOTE_RETRY_MS[Math.min(this.tries, last)] as number
    // the same reason every half hour says nothing new
    if (this.tries++ <= last) this.d.audit(event, { chat: this.d.chat, ...fields, next: `${wait / 1000} s` })
    this.later(q, wait)
  }

  /** The one timer: after `ms`, brings the session to what is wanted then. */
  private later(q: SdkQuery, ms: number): void {
    this.stopTimer()
    if (!q.enableRemoteControl) return
    this.timer = this.d.clock.setTimeout(() => {
      if (!this.want().on) void this.turnOff(q)
      else if (this.live) this.later(q, LOOK_MS)
      else void this.connect(q)
    }, ms)
  }

  /** The owner's `/remote-control [name]` or `/remote-control off`; `typedAt`: when it was typed, if known. */
  async command(args: string, typedAt?: number): Promise<SlashAnswer> {
    const { q } = this
    if (isRemoteOff(args)) {
      this.keep({ on: false, ...(typedAt === undefined ? {} : { at: typedAt }) })
      this.calls++ // one on its way no longer counts
      this.stopTimer()
      const off = !q || (await this.turnOff(q, true)) || this.q !== q
      return { ok: true, text: off ? REMOTE_WORDS.off : REMOTE_WORDS.offLater }
    }
    if (!q) return { ok: false, text: REMOTE_WORDS.notRunning }
    if (!q.enableRemoteControl) return { ok: false, text: REMOTE_WORDS.cannot }
    const before = this.want()
    // an "off" typed after this "on" was: it stands
    if (typedAt !== undefined && (before.at ?? 0) > typedAt) return { ok: true, text: REMOTE_WORDS.off }
    const name = clean(args) ?? before.name
    this.keep({ on: true, ...(name ? { name } : {}) })
    this.tries = 0
    this.told = false
    const on = this.live?.name === (name ?? this.usual) || (await this.connect(q))
    // "off" was typed while it connected
    if (!this.want().on) return { ok: true, text: this.told ? REMOTE_WORDS.offLater : REMOTE_WORDS.off }
    return { ok: true, text: on && this.live ? REMOTE_WORDS.on(this.live) : REMOTE_WORDS.later }
  }

  private keep(c: Choice): void {
    keepChoice(this.d.home(), this.d.chat, c)
  }
}

export const REMOTE_WORDS = {
  on: (l: { name: string; url?: string }) =>
    `Remote Control is on for this chat, as ${l.name}. It stays on after a restart. Anyone signed in to your Claude account can use this chat from there, allow what it asks, and make it ask less. To turn it off, type /remote-control off.${l.url ? `\n${l.url}` : ''}`,
  later: 'Remote Control could not connect yet. Talos keeps trying.',
  off: 'Remote Control is off for this chat.',
  offLater: 'Remote Control did not turn off yet. Talos keeps trying.',
  offSaved: 'Remote Control is off for this chat from now on. If it is connected now, Talos ends it shortly.',
  cannot: 'The agent in this chat has no Remote Control.',
  notRunning: "The session isn't running; start it first.",
  ownerOnly: 'Only you can change Remote Control, by typing it in the chat.',
}
