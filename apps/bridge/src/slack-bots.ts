// Slack bot tokens on the owner's computer (#1812, part 2a). A bot connection keeps its Signing Secret on the relay; the bot TOKEN
// (the one that lets the agent answer as the bot) lives only here, in the bridge's secret store, service `talos-slack-bot`, account
// `<connection id>`, with the identity `auth.test` reported ({user_id, team_id}).
//
// What this file does:
//   - `setToken` / `removeToken`: the cli op behind `talos-app slack bot-token <connection> [--remove]`. The token is checked with
//     `auth.test`, and against the bot the relay learned from the connection's own events, before it is stored.
//   - the `slack_reply` status key in config.json (bridge-written only): `{ <conn>: { name, status: none | set | invalid } }`,
//     refreshed at start and every ten minutes while the relay lists `slack-bot-read/1`.
//   - revoke and rotate: a connection the relay says is gone loses its token; a token Slack no longer accepts, or one that no longer
//     matches the bot the relay learned, is `invalid`.
//
// The token is read into exactly one place: the Authorization header of the `auth.test` fetch. It is never put in an error, a log
// line, an answer or the config. Slack's answers are mapped by their `error` code to the fixed sentences below, and a failed fetch is
// mapped by class: no message text from either is ever kept.

import { ConnId, type SecretStore, SLACK_BOT_READ_FEATURE } from '@talos-app/protocol'
import type { Clock } from './clock.ts'
import type { Logger } from './log.ts'
import { redact } from './redact.ts'
import type { FetchFn, RelayHttp } from './relay-http.ts'
import { SecretError } from './secrets/store.ts'
import { type Post, type PostOutcome, postMessage, REPLY_SENTENCES, REPLY_TEXT_MAX } from './slack-send.ts'

export const SLACK_BOT_SERVICE = 'talos-slack-bot'
export const SLACK_AUTH_TEST_URL = 'https://slack.com/api/auth.test'
/** How often the list of bot connections is read again. */
export const SLACK_LIST_EVERY_MS = 10 * 60_000
const SLACK_TIMEOUT_MS = 15_000

export type SlackReplyStatus = 'none' | 'set' | 'invalid'
export type SlackReplyMap = Record<string, { name: string; status: SlackReplyStatus }>

/** The only words this feature answers a command with. Nothing from Slack or the relay is passed through. */
export const SENTENCES = {
  updateRelay: 'Update your relay first.',
  dmFirst: 'DM the bot once, then run this again.',
  noSuchConnection: "There's no Slack bot connection with that id.",
  relayDown: "The relay can't be asked right now. Try again in a minute.",
  wrongBot:
    "That token belongs to a different Slack bot or workspace than this connection's. Copy the Bot User OAuth Token of this connection's own app.",
  notABotToken: "That isn't a Slack bot token. A bot token starts with xoxb-.",
  slackRefused: "Slack didn't accept that token.",
  slackBusy: 'Slack is busy right now. Try again in a minute.',
  slackOther: 'Slack could not check that token.',
  slackUnreachable: "Couldn't reach Slack. Try again in a minute.",
  keyringLocked:
    "This computer's key store is locked or not available, so nothing was changed. Unlock it and try again.",
  removed: 'Removed. Replies from this connection need a new token.',
  nothingToRemove: 'No token was saved for that connection.',
  failed: 'That did not work. Nothing was changed.',
} as const

/** Did the sentence say the token was saved or removed? (The command's exit code; every other sentence is a refusal.) */
export const isDoneSentence = (say: string): boolean => say.startsWith('Saved: ') || say === SENTENCES.removed

export type SlackBotsDeps = {
  http: Pick<RelayHttp, 'getSlackBot' | 'listSlackBots'>
  /** This home's secret store (opened on first use; a failure to open is tried again next time). */
  store: () => Promise<SecretStore>
  fetch: FetchFn
  clock: Clock
  log: Pick<Logger, 'warn' | 'info'>
  /** False while this bridge is superseded or closing: nothing is read or written then (a newer bridge owns config.json). Absent = always active. */
  active?: () => boolean
  /** One owner line in a thread (the bridge's usual system notice); absent = none is posted. */
  notice?: (text: string, thread: string) => void | Promise<void>
  /** The `slack_reply` key of config.json: read it, and write the whole new value. */
  status: { read(): SlackReplyMap | undefined; write(next: SlackReplyMap): void }
}

type Stored = { token: string; user_id: string; team_id: string }
/** What a reply may go ahead on: the connection's name and thread (never the token). */
export type ReplyGate = { ok: true; name: string; thread: string } | { ok: false; say: string }
/** Who the bot is, for `slack_whoami`. */
export type Whoami = { ok: true; name: string; thread: string; bot: string; team: string } | { ok: false; say: string }
type Check =
  | { kind: 'ok'; user_id: string; team_id: string; user: string; team: string }
  | { kind: 'refused' | 'revoked' | 'busy' | 'other' | 'unreachable' }

/** What makes a token "no longer good" for the status: Slack's own words for a revoked or closed one. */
const REVOKED = new Set(['invalid_auth', 'token_revoked', 'account_inactive'])
const REFUSED = new Set([...REVOKED, 'not_authed', 'token_expired', 'invalid_token'])
const BOT_TOKEN = /^xoxb-[A-Za-z0-9-]{10,200}$/

/** A name Slack gave, made safe to print: no control characters, no token-looking text, short. */
const plain = (s: unknown, fallback: string): string => {
  const t = redact(typeof s === 'string' ? s : '')
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, 80)
  return t || fallback
}

export class SlackBots {
  private supported = false
  private started = false
  /** The start check (`auth.test` for every stored token) is still owed: cleared only when every token had a conclusive answer. */
  private checkOwed = false
  /** Tokens whose start check was conclusive in this process. */
  private readonly checked = new Set<string>()
  private timer: unknown
  private stopped = false
  private chain: Promise<unknown> = Promise.resolve()
  /** Connections whose token Slack no longer accepts, from the start check. Cleared when a new token is stored. */
  private readonly authBad = new Set<string>()
  /** Connections the owner was already told about, until they are good again. */
  private readonly told = new Set<string>()
  /** Sends go one at a time: a retry after Retry-After never overlaps another post. */
  private sendChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly d: SlackBotsDeps) {}

  /** Called with each `ready.features`: the routes are used only when the relay lists `slack-bot-read/1`. */
  onReady(features: readonly string[]): void {
    if (this.stopped) return
    this.supported = features.includes(SLACK_BOT_READ_FEATURE)
    if (!this.supported) {
      this.started = false
      this.disarm()
      return
    }
    if (this.started) return
    this.started = true
    this.checkOwed = true
    this.checked.clear()
    this.arm()
    void this.serial(() => this.refresh())
  }

  stop(): void {
    this.stopped = true
    this.disarm()
  }

  /** Resolves when everything queued so far has finished (tests, and a clean stop). */
  async idle(): Promise<void> {
    for (;;) {
      const c = this.chain
      await c.catch(() => {})
      if (c === this.chain) return
    }
  }

  private arm() {
    this.disarm()
    this.timer = this.d.clock.setTimeout(() => {
      this.timer = undefined
      if (this.stopped || !this.supported) return
      this.arm()
      void this.serial(() => this.refresh())
    }, SLACK_LIST_EVERY_MS)
  }

  private disarm() {
    if (this.timer !== undefined) this.d.clock.clearTimeout(this.timer)
    this.timer = undefined
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  // ---- the cli op ---------------------------------------------------------------------------------------------------------

  /** `talos-app slack bot-token <connection>`: one fixed sentence, the saved one or a refusal. Never throws. */
  setToken(conn: string, token: string): Promise<string> {
    // never cut short: the queue is held until the op really finishes, so a later remove or refresh runs after it, never beside it. The
    // command waits long enough for the worst case (cli: 75 s); if it gives up anyway it says the token may have been saved.
    return this.serial(async () => {
      try {
        return await this.setTokenNow(conn, token)
      } catch (e) {
        return this.sentenceFor(e)
      }
    })
  }

  /** `--remove`. */
  removeToken(conn: string): Promise<string> {
    return this.serial(async () => {
      try {
        if (!ConnId.safeParse(conn).success) return SENTENCES.noSuchConnection
        const store = await this.d.store()
        if ((await store.has(SLACK_BOT_SERVICE, conn)) === false) return SENTENCES.nothingToRemove
        await store.delete(SLACK_BOT_SERVICE, conn)
        this.authBad.delete(conn)
        this.setOne(conn, undefined, 'none')
        return SENTENCES.removed
      } catch (e) {
        return this.sentenceFor(e)
      }
    })
  }

  private sentenceFor(e: unknown): string {
    // class and code only: an error's own text is never kept (it could carry anything)
    this.d.log.warn('slack bot token not saved', { class: e instanceof SecretError ? `secret_${e.code}` : 'other' })
    return e instanceof SecretError ? SENTENCES.keyringLocked : SENTENCES.failed
  }

  private async setTokenNow(conn: string, token: string): Promise<string> {
    if (!this.supported) return SENTENCES.updateRelay
    if (!ConnId.safeParse(conn).success) return SENTENCES.noSuchConnection
    if (!BOT_TOKEN.test(token)) return SENTENCES.notABotToken
    // the relay first: a token is not sent to Slack for a connection that cannot be checked or has not learned its bot yet
    let relay: Awaited<ReturnType<SlackBotsDeps['http']['getSlackBot']>>
    try {
      relay = await this.d.http.getSlackBot(conn)
    } catch (e) {
      this.d.log.warn('slack bot token not checked: relay not asked', {
        conn,
        status: (e as { status?: number }).status,
      })
      return SENTENCES.relayDown
    }
    if (relay.kind === 'gone') return SENTENCES.noSuchConnection
    const { bot_user_id, bot_app_id, team_id } = relay.bot
    if (bot_user_id === null || bot_app_id === null || team_id === null) return SENTENCES.dmFirst
    const check = await this.authTest(token, conn)
    if (check.kind !== 'ok') {
      return check.kind === 'busy'
        ? SENTENCES.slackBusy
        : check.kind === 'unreachable'
          ? SENTENCES.slackUnreachable
          : check.kind === 'other'
            ? SENTENCES.slackOther
            : SENTENCES.slackRefused
    }
    if (check.user_id !== bot_user_id || check.team_id !== team_id) return SENTENCES.wrongBot
    const store = await this.d.store()
    const value: Stored = { token, user_id: check.user_id, team_id: check.team_id }
    await store.set(SLACK_BOT_SERVICE, conn, JSON.stringify(value))
    this.authBad.delete(conn)
    this.told.delete(conn)
    this.setOne(conn, relay.bot.name, 'set')
    return `Saved: replies go out as @${plain(check.user, 'the bot')} in ${plain(check.team, 'your workspace')}.`
  }

  // ---- replying -----------------------------------------------------------------------------------------------------------

  /**
   * Every check that stands between a reply and Slack, with a fresh read of the connection from the relay: the exact 404 deletes the
   * token; paused, not yet learned, no token, a token that no longer fits the bot the relay learned, or one Slack stopped accepting are
   * refused in a fixed sentence. `want` is a reply record's team and bot: a message for another workspace or bot is refused.
   * Never returns the token.
   */
  async prepareReply(conn: string, want?: { team_id: string; bot_user_id: string }): Promise<ReplyGate> {
    const g = await this.gate(conn, want)
    return g.ok ? { ok: true, name: g.name, thread: g.thread } : g
  }

  private async gate(
    conn: string,
    want?: { team_id: string; bot_user_id: string },
  ): Promise<{ ok: true; name: string; thread: string; stored: Stored } | { ok: false; say: string }> {
    const no = (say: string) => ({ ok: false as const, say })
    if (this.stopped || !this.supported) return no(SENTENCES.updateRelay)
    if (!ConnId.safeParse(conn).success) return no(SENTENCES.noSuchConnection)
    let relay: Awaited<ReturnType<SlackBotsDeps['http']['getSlackBot']>>
    try {
      relay = await this.d.http.getSlackBot(conn)
    } catch (e) {
      this.d.log.warn('slack reply: relay not asked', { conn, status: (e as { status?: number }).status })
      return no(SENTENCES.relayDown)
    }
    let store: SecretStore
    try {
      store = await this.d.store()
    } catch {
      return no(SENTENCES.keyringLocked)
    }
    if (relay.kind === 'gone') {
      await this.forget(store, conn)
      return no(REPLY_SENTENCES.removed)
    }
    const b = relay.bot
    if (b.status === 'paused') return no(REPLY_SENTENCES.paused)
    if (b.bot_user_id === null || b.bot_app_id === null || b.team_id === null) return no(REPLY_SENTENCES.notLearned)
    let stored: Stored | undefined
    try {
      stored = await this.readStored(store, conn)
    } catch (e) {
      return no(e instanceof SecretError ? SENTENCES.keyringLocked : SENTENCES.failed)
    }
    if (!stored) return no(REPLY_SENTENCES.noToken)
    // the relay learned another bot or workspace than the token belongs to: the same state the refresh reports
    if (b.bot_user_id !== stored.user_id || b.team_id !== stored.team_id) {
      this.markInvalid(conn, b.name, b.thread)
      return no(REPLY_SENTENCES.invalid)
    }
    if (this.authBad.has(conn) || this.d.status.read()?.[conn]?.status === 'invalid') return no(REPLY_SENTENCES.invalid)
    if (want && (want.team_id !== stored.team_id || want.bot_user_id !== stored.user_id))
      return no(REPLY_SENTENCES.otherBot)
    return { ok: true, name: b.name, thread: b.thread, stored }
  }

  /** The connection is gone: its token, its status row. */
  private async forget(store: SecretStore, conn: string) {
    try {
      await store.delete(SLACK_BOT_SERVICE, conn)
      this.d.log.info('slack bot token removed: the connection is gone', { conn })
    } catch (e) {
      this.d.log.warn('slack bot token not removed', { conn, class: e instanceof SecretError ? e.code : 'other' })
    }
    this.authBad.delete(conn)
    this.told.delete(conn)
    const prev = this.d.status.read()
    if (prev && conn in prev) {
      const { [conn]: _gone, ...rest } = prev
      this.write(rest)
    }
  }

  /** The token no longer fits (or Slack no longer takes it): `invalid` in the status, and the owner told the first time. */
  private markInvalid(conn: string, name: string, thread: string, bad = false) {
    if (bad) this.authBad.add(conn)
    const was = this.d.status.read()?.[conn]?.status
    this.setOne(conn, name, 'invalid')
    this.maybeTell(conn, { name, status: 'invalid' }, was, thread)
  }

  /** Posts one reply. Goes through the checks above first (a fresh read of the connection), then the one fetch. Never throws. */
  send(
    conn: string,
    post: Post & { team_id: string; bot_user_id: string },
    /** Asked again after the send's turn in the queue and the checks, right before the post: a sentence refuses it. */
    stillWanted?: () => string | undefined,
  ): Promise<PostOutcome> {
    const run = this.sendChain.then(
      () => this.sendNow(conn, post, stillWanted),
      () => this.sendNow(conn, post, stillWanted),
    )
    this.sendChain = run.catch(() => {})
    return run
  }

  private async sendNow(
    conn: string,
    post: Post & { team_id: string; bot_user_id: string },
    stillWanted?: () => string | undefined,
  ): Promise<PostOutcome> {
    try {
      if (post.text.trim() === '' || post.text.length > REPLY_TEXT_MAX)
        return { kind: 'not_sent', say: REPLY_SENTENCES.badText }
      const g = await this.gate(conn, { team_id: post.team_id, bot_user_id: post.bot_user_id })
      if (!g.ok) return { kind: 'not_sent', say: g.say }
      const no = stillWanted?.()
      if (no !== undefined) return { kind: 'not_sent', say: no }
      // the token is read here and goes into the one Authorization header, nowhere else
      const out = await postMessage(this.d, g.stored.token, conn, {
        channel: post.channel,
        text: post.text,
        thread_ts: post.thread_ts,
      })
      if (out.kind === 'not_sent' && out.revoked) {
        this.markInvalid(conn, g.name, g.thread, true)
        return { kind: 'not_sent', say: out.say }
      }
      return out
    } catch (e) {
      this.d.log.warn('slack reply failed', { conn, class: e instanceof SecretError ? `secret_${e.code}` : 'other' })
      return { kind: 'maybe', say: REPLY_SENTENCES.maybe }
    }
  }

  /** `slack_whoami`: the bot's and the workspace's names, from `auth.test` with the saved token. */
  async whoami(conn: string): Promise<Whoami> {
    try {
      const g = await this.gate(conn)
      if (!g.ok) return g
      const c = await this.authTest(g.stored.token, conn)
      if (c.kind === 'revoked') {
        this.markInvalid(conn, g.name, g.thread, true)
        return { ok: false, say: REPLY_SENTENCES.invalid }
      }
      if (c.kind !== 'ok') return { ok: false, say: SENTENCES.slackOther }
      if (c.user_id !== g.stored.user_id || c.team_id !== g.stored.team_id) {
        this.markInvalid(conn, g.name, g.thread)
        return { ok: false, say: REPLY_SENTENCES.invalid }
      }
      return {
        ok: true,
        name: g.name,
        thread: g.thread,
        bot: plain(c.user, 'the bot'),
        team: plain(c.team, 'your workspace'),
      }
    } catch (e) {
      this.d.log.warn('slack whoami failed', { conn, class: e instanceof SecretError ? `secret_${e.code}` : 'other' })
      return { ok: false, say: SENTENCES.failed }
    }
  }

  // ---- Slack --------------------------------------------------------------------------------------------------------------

  /** `auth.test` with the token in the Authorization header and nowhere else. */
  private async authTest(token: string, conn: string): Promise<Check> {
    let res: Response
    try {
      res = await this.d.fetch(SLACK_AUTH_TEST_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
        redirect: 'error',
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      })
    } catch (e) {
      this.d.log.warn('slack auth.test failed', {
        conn,
        class: (e as Error)?.name === 'TimeoutError' ? 'timeout' : 'network',
      })
      return { kind: 'unreachable' }
    }
    if (res.status === 429) return { kind: 'busy' }
    if (res.status !== 200) {
      this.d.log.warn('slack auth.test failed', { conn, http: res.status })
      return { kind: res.status >= 500 ? 'unreachable' : 'other' }
    }
    let body: Record<string, unknown>
    try {
      body = (await res.json()) as Record<string, unknown>
    } catch {
      return { kind: 'other' }
    }
    if (body.ok === true) {
      if (typeof body.user_id !== 'string' || typeof body.team_id !== 'string') return { kind: 'other' }
      return {
        kind: 'ok',
        user_id: body.user_id,
        team_id: body.team_id,
        user: plain(body.user, ''),
        team: plain(body.team, ''),
      }
    }
    const code = typeof body.error === 'string' ? body.error : ''
    // the code is logged only when it is one of Slack's own known words
    this.d.log.warn('slack auth.test said no', {
      conn,
      code: REFUSED.has(code) || code === 'ratelimited' ? code : 'other',
    })
    if (code === 'ratelimited') return { kind: 'busy' }
    if (REVOKED.has(code)) return { kind: 'revoked' }
    return { kind: REFUSED.has(code) ? 'refused' : 'other' }
  }

  // ---- the status key -----------------------------------------------------------------------------------------------------

  private write(next: SlackReplyMap) {
    const sorted: SlackReplyMap = {}
    for (const k of Object.keys(next).sort()) sorted[k] = next[k] as SlackReplyMap[string]
    const prev = this.d.status.read()
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(sorted)) return
    try {
      this.d.status.write(sorted)
    } catch (e) {
      this.d.log.warn('slack_reply status not written', { class: (e as Error)?.name ?? 'error' })
    }
  }

  /** One connection's status after a token was stored or removed. A removal never adds a row the relay did not report. */
  private setOne(conn: string, name: string | undefined, status: SlackReplyStatus) {
    const prev = this.d.status.read() ?? {}
    const was = prev[conn]
    if (!was && status === 'none') return
    this.write({ ...prev, [conn]: { name: name ?? was?.name ?? 'Slack bot', status } })
  }

  private async readStored(store: SecretStore, conn: string): Promise<Stored | undefined> {
    const raw = await store.get(SLACK_BOT_SERVICE, conn)
    if (raw === undefined) return undefined
    try {
      const v = JSON.parse(raw) as Partial<Stored>
      return typeof v.token === 'string' && typeof v.user_id === 'string' && typeof v.team_id === 'string'
        ? (v as Stored)
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Reads the list of bot connections and rewrites `slack_reply`. A token whose connection the relay says is gone (the exact 404
   * only) is deleted; at `start` every stored token is also checked with Slack. A list or a store that cannot be read leaves
   * everything as it was.
   */
  private async refresh(): Promise<void> {
    if (this.stopped || !this.supported || this.d.active?.() === false) return
    let list: Awaited<ReturnType<SlackBotsDeps['http']['listSlackBots']>>
    try {
      list = await this.d.http.listSlackBots()
    } catch (e) {
      this.d.log.warn('slack bots: list not read', { status: (e as { status?: number }).status })
      return
    }
    let store: SecretStore
    try {
      store = await this.d.store()
    } catch {
      this.d.log.warn('slack bots: key store not open', {})
      return
    }
    const prev = this.d.status.read() ?? {}
    const names = new Map(list.map((i) => [i.conn_id, i.name]))
    const threads = new Map(list.map((i) => [i.conn_id, i.thread]))
    const conns = new Set([...names.keys(), ...Object.keys(prev).filter((c) => ConnId.safeParse(c).success)])
    const next: SlackReplyMap = {}
    let complete = true
    for (const conn of conns) {
      const entry = await this.statusOf(store, conn, names.get(conn), prev[conn], () => {
        complete = false
      })
      if (entry) next[conn] = entry
      this.maybeTell(conn, entry, prev[conn]?.status, threads.get(conn))
    }
    if (complete) this.checkOwed = false
    if (!this.stopped && this.d.active?.() !== false) this.write(next)
  }

  /** One owner line, the first time a connection's token turns invalid (not on later refreshes, not again after a restart). */
  private maybeTell(
    conn: string,
    entry: SlackReplyMap[string] | undefined,
    was: SlackReplyStatus | undefined,
    thread: string | undefined,
  ) {
    if (entry?.status !== 'invalid') return void this.told.delete(conn)
    if (was === 'invalid' || this.told.has(conn) || !thread || !this.d.notice) return
    this.told.add(conn)
    const name = plain(entry.name, 'a Slack bot')
    // one wording everywhere: the Mac's Settings field is not built yet (the Mac UI changes this line when it ships)
    const text = `The Slack token for "${name}" stopped working, so your agent cannot reply as that bot. Run: talos-app slack bot-token ${conn}`
    try {
      void Promise.resolve(this.d.notice(text, thread)).catch(() => this.d.log.warn('slack bot notice not sent', {}))
    } catch {
      this.d.log.warn('slack bot notice not sent', {})
    }
  }

  private async statusOf(
    store: SecretStore,
    conn: string,
    listed: string | undefined,
    was: SlackReplyMap[string] | undefined,
    notDone: () => void,
  ): Promise<SlackReplyMap[string] | undefined> {
    let has: boolean | undefined
    try {
      has = await store.has(SLACK_BOT_SERVICE, conn)
    } catch {
      has = undefined
    }
    if (has !== true) {
      if (listed === undefined) return undefined // no token and no longer listed
      if (has === undefined) notDone() // cannot tell whether there is a token to check
      return { name: listed, status: has === undefined ? (was?.status ?? 'none') : 'none' }
    }
    // a token is stored: ask the relay about this one connection. Only the exact "not a bot connection" answer deletes it.
    let relayBot: Awaited<ReturnType<SlackBotsDeps['http']['getSlackBot']>> | undefined
    try {
      relayBot = await this.d.http.getSlackBot(conn)
    } catch (e) {
      this.d.log.warn('slack bot: relay not asked', { conn, status: (e as { status?: number }).status })
    }
    if (relayBot?.kind === 'gone') {
      try {
        await store.delete(SLACK_BOT_SERVICE, conn)
        this.d.log.info('slack bot token removed: the connection is gone', { conn })
      } catch (e) {
        this.d.log.warn('slack bot token not removed', { conn, class: e instanceof SecretError ? e.code : 'other' })
      }
      this.authBad.delete(conn)
      return undefined
    }
    const name = listed ?? (relayBot?.kind === 'found' ? relayBot.bot.name : undefined) ?? was?.name ?? 'Slack bot'
    let saved: Stored | undefined
    try {
      saved = await this.readStored(store, conn)
    } catch {
      notDone()
      return { name, status: was?.status ?? 'set' } // unreadable right now: as it was
    }
    if (!saved) return { name, status: 'invalid' }
    let fallback: SlackReplyStatus = 'set'
    if (this.checkOwed && !this.checked.has(conn)) {
      const c = await this.authTest(saved.token, conn)
      if (c.kind === 'revoked') this.authBad.add(conn)
      else if (c.kind === 'ok' && (c.user_id !== saved.user_id || c.team_id !== saved.team_id)) this.authBad.add(conn)
      else if (c.kind === 'ok') this.authBad.delete(conn)
      if (c.kind === 'revoked' || c.kind === 'ok') this.checked.add(conn)
      else {
        // busy, unreachable or anything else says nothing about the token: it keeps the status it had, and the check is still owed
        notDone()
        fallback = was?.status ?? 'set'
      }
    }
    if (this.authBad.has(conn)) return { name, status: 'invalid' }
    if (relayBot?.kind === 'found') {
      const b = relayBot.bot
      // the relay learned another bot (a new signing secret, another app): the stored identity no longer fits it
      if (
        (b.bot_user_id !== null && b.bot_user_id !== saved.user_id) ||
        (b.team_id !== null && b.team_id !== saved.team_id)
      )
        return { name, status: 'invalid' }
    }
    return { name, status: fallback }
  }
}
