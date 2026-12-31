// Signing Claude Code in again, with nobody at a terminal (Linux and WSL; the Mac app has the same flow in ClaudeLoginSession.swift).
// The supervisor runs `claude auth login` on a pty of its own, reads the sign-in link off that pty's screen, and feeds the owner's code
// to it through ONE gate (`submitCode`). Nothing of what the CLI prints is kept beyond the screen's last rows, and the code is never
// stored, logged or put in an audit field: it is written to the pty, then Return as a write of its own.
//
// Why Return is its own write: Claude Code takes a burst of more than about 64 characters as a paste and drops an Enter inside it, and a
// real code is longer than that (Mac, 2.1.322: 89 characters in one write were never submitted; the code, then a lone Return, was
// answered in 2 to 6 seconds).
//
// A wrong code: the CLI ends the login. The flow says so (`error: 'wrong_code'`), starts a fresh login (a new link) and keeps asking, so
// the owner is offered a retry, never an empty card. A signed-in answer from `claude auth status --json` (never the screen's words)
// ends the flow and calls `onSignedIn` once, which is where the sessions that were waiting on the sign-in resume.
import { cleanSignInCode, signInUrlAllowed } from '@talos-app/protocol'
import type { Subprocess } from 'bun'
import { AuthExpiry, type ExpiryLine } from '../sdk-thread/auth-expiry.ts'

export interface SignInScreen {
  url: string | null
  wantsCode: boolean
  /** The CLI said the code was not accepted. */
  rejected: boolean
}

const REJECTED =
  /invalid (authorization )?code|oauth error|login failed|authentication failed|code (was )?(not accepted|expired)|request failed with status(?: code)? 400\b/i

/** What the login's screen shows: the first official https link, whether it waits for a pasted code, whether it refused one. */
export function parseSignInScreen(rows: readonly string[]): SignInScreen {
  let url: string | null = null
  let wantsCode = false
  let rejected = false
  for (const row of rows) {
    if (/paste code here/i.test(row)) wantsCode = true
    if (REJECTED.test(row)) rejected = true
    if (url !== null) continue
    for (const m of row.matchAll(/https?:\/\/[^\s<>"']+/g)) {
      const cand = m[0].replace(/[.,;:!?)\]}]+$/, '')
      if (signInUrlAllowed(cand)) {
        url = cand
        break
      }
    }
  }
  return { url, wantsCode, rejected }
}

/** One run of printable characters, as it is: no control character and no space, so no other key can ride along. */
export function validCode(code: string): boolean {
  return cleanSignInCode(code) === code
}

export interface LoginPty {
  /** The screen as text rows (escape sequences removed). */
  rows(): string[]
  write(text: string): boolean
  alive(): boolean
  /** The login's exit status once it has ended (0: it took the code and signed in); null while it runs or when not known. */
  exitCode?(): number | null
  kill(): void
  pid: number | null
}

/** Rows of text from a raw terminal stream: escapes dropped, a carriage return starts the row over. Enough to read a link and a prompt. */
export function rowsFromStream(raw: string): string[] {
  const noEsc = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this is the escape-sequence matcher
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this is the escape-sequence matcher
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this is the escape-sequence matcher
    .replace(/\x1b[()][A-Za-z0-9]|\x1b./g, '')
  const rows: string[] = []
  for (const line of noEsc.split('\n')) {
    const parts = line.split('\r').filter((p) => p !== '')
    rows.push(parts.length > 0 ? (parts[parts.length - 1] as string) : '')
  }
  return rows.slice(-60)
}

/** `claude auth login` on a pty this process owns (Bun's own terminal support). Wide, so a long link is one row. */
export function bunLoginPty(claude: string, env: Record<string, string>): LoginPty {
  if (!claude.startsWith('/')) throw new Error('claude is not an absolute path')
  let buf = ''
  const dec = new TextDecoder()
  // nobody pressed anything: the CLI is told its browser is `true`, so no sign-in page opens here (the link goes to the phone)
  const proc: Subprocess = Bun.spawn([claude, 'auth', 'login'], {
    env: { TERM: 'xterm-256color', ...env, BROWSER: '/usr/bin/true' },
    cwd: env.HOME ?? '/',
    terminal: {
      cols: 600,
      rows: 40,
      data(_t, d) {
        buf = (buf + dec.decode(d, { stream: true })).slice(-65536)
      },
    },
  })
  let done = false
  let code: number | null = null
  void proc.exited.then((c) => {
    code = c
    done = true
  })
  return {
    rows: () => rowsFromStream(buf),
    write: (text) => {
      if (done) return false
      try {
        proc.terminal?.write(text)
        return true
      } catch {
        return false
      }
    },
    alive: () => !done,
    exitCode: () => code,
    kill: () => {
      if (!done) proc.kill()
    },
    pid: proc.pid,
  }
}

/** `claude auth status --json`: `loggedIn` decides when the JSON has it; anything unreadable is unknown, never a no. */
export async function claudeAuthStatus(claude: string, env: Record<string, string>): Promise<'in' | 'out' | 'unknown'> {
  if (!claude.startsWith('/')) return 'unknown'
  try {
    const p = Bun.spawn([claude, 'auth', 'status', '--json'], {
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const timer = setTimeout(() => p.kill(), 15_000)
    const out = await new Response(p.stdout).text()
    await p.exited
    clearTimeout(timer)
    try {
      const j = JSON.parse(out) as { loggedIn?: unknown }
      if (typeof j.loggedIn === 'boolean') return j.loggedIn ? 'in' : 'out'
    } catch {}
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/** A login that dies with no code typed is started this many times in all, each start waiting twice as long as the last. */
const IDLE_LOGINS = 3
const RESPAWN_MS = 5_000
/** A login that took a code and neither ended nor signed in within this is hung: shorter than SIGNIN_RESULT_WAIT_MS. */
const CODE_WAIT_MS = 90_000
/** After this many sign-ins that ended with no code typed, the next waits until the owner has been heard from. */
const UNATTENDED_TRIES = 3
/** The wait before the card nobody took is offered again. */
const NEXT_CARD_MS = 10 * 60_000
/** How often a sign-in is looked for while sessions wait and no card is about to come. */
const SIGNED_IN_LOOK_MS = 5 * 60_000
/** How long a thread that was busy at the sign-in is waited for (the same as a report's window). */
const REPORT_WINDOW_MS = 10 * 60_000

export type SignInState =
  | { phase: 'idle' }
  | { phase: 'waiting'; url: string | null; wantsCode: boolean; error: 'wrong_code' | null; attempt: number }
  | { phase: 'signed_in' }
  | { phase: 'failed'; why: 'could_not_start' | 'timed_out' | 'login_ended' }

export type SubmitResult =
  | { ok: true }
  | { ok: false; reason: 'not_waiting' | 'not_asking' | 'bad_code' | 'write_failed' }

export interface SignInDeps {
  spawn: () => LoginPty
  status: () => Promise<'in' | 'out' | 'unknown'>
  /** Called once when Claude is signed in: the sessions that waited on it resume or restart here. */
  onSignedIn: () => void | Promise<void>
  pollMs?: number
  returnDelayMs?: number
  /** The whole sign-in gets this long. */
  limitMs?: number
  /** The wait before the first restart of a login that died with no code typed. */
  respawnMs?: number
  codeWaitMs?: number
  /**
   * A stamp of where Claude keeps its login, never its contents: the credentials file's mtime and size (Linux, WSL; '' when the file is
   * not there), or the keychain item's modification date (Mac). null: the stamp cannot be read, so a login that follows a report is
   * then done only on exit 0 (with the process ended, a code typed, no rejection and the probe saying signed in). Absent: the same.
   */
  tokenStamp?: () => string | null | Promise<string | null>
}

export class SignInFlow {
  state: SignInState = { phase: 'idle' }
  private pty: LoginPty | null = null
  private run: Promise<void> | null = null
  private cancelled = false
  private attempt = 1
  private error: 'wrong_code' | null = null
  private submitted = false
  /** The credentials stamp taken just before this login's code was written (a new token is a change after it). */
  private stampAtSubmit: string | null = null
  /** A rejection was shown after a code was typed into this login. */
  private rejectedSeen = false
  /**
   * This login was started because a session's turn failed to authenticate. The account probe says signed in for an expired or
   * revoked token, so it cannot end this login: only the login's own end does, and then the probe must say signed in (the exit code is only a hint).
   */
  needExit = false
  /** A code was typed into one of this run's logins: somebody is there. */
  codeTyped = false
  private submittedAt = 0
  private idleDeaths = 0
  private checkedAfterEnd = false
  private lastStatusAt = 0
  /** Counts the logins started by this flow, and when (wall clock, ms) the one running gives up. */
  runs = 0
  endsAtMs = 0

  constructor(private readonly d: SignInDeps) {}

  get pid(): number | null {
    return this.pty?.alive() ? this.pty.pid : null
  }

  /** false when a sign-in is already running. */
  start(): boolean {
    if (this.run !== null) return false
    this.cancelled = false
    this.attempt = 1
    this.error = null
    this.codeTyped = false
    this.idleDeaths = 0
    // the last run's ending is not this one's: the first thing the loop does takes a while
    this.state = { phase: 'idle' }
    this.runs += 1
    this.endsAtMs = Date.now() + (this.d.limitMs ?? 15 * 60_000)
    this.run = this.loop().finally(() => {
      this.run = null
    })
    return true
  }

  settled(): Promise<void> {
    return this.run ?? Promise.resolve()
  }

  cancel(): void {
    this.cancelled = true
    this.pty?.kill()
  }

  private begin(): boolean {
    try {
      this.pty = this.d.spawn()
    } catch {
      this.pty = null
      return false
    }
    this.submitted = false
    this.rejectedSeen = false
    this.stampAtSubmit = null
    this.checkedAfterEnd = false
    return true
  }

  private async loop(): Promise<void> {
    const poll = this.d.pollMs ?? 250
    const deadline = this.endsAtMs
    // already signed in: nothing to do but resume
    if (!this.needExit && (await this.d.status()) === 'in' && !this.cancelled) return this.finish()
    if (this.cancelled) return // Talos is quitting: nothing is started any more
    if (!this.begin()) {
      this.state = { phase: 'failed', why: 'could_not_start' }
      return
    }
    this.state = { phase: 'waiting', url: null, wantsCode: false, error: null, attempt: this.attempt }
    try {
      while (true) {
        if (this.cancelled) {
          this.state = { phase: 'idle' }
          return
        }
        if (Date.now() >= deadline) {
          this.state = { phase: 'failed', why: 'timed_out' }
          return
        }
        const pty = this.pty as LoginPty
        const screen = pty.alive() ? parseSignInScreen(pty.rows()) : { url: null, wantsCode: false, rejected: false }
        // a rejection is read off the last rows even after the login has ended: its last words are often the refusal
        if (this.submitted && parseSignInScreen(pty.rows()).rejected) this.rejectedSeen = true
        if (pty.alive()) {
          if (screen.rejected && this.submitted) this.error = 'wrong_code'
          this.state = {
            phase: 'waiting',
            url: screen.url,
            wantsCode: screen.wantsCode,
            error: this.error,
            attempt: this.attempt,
          }
        }
        const ended = !pty.alive()
        // a rejected code ends the login: a fresh one gives a fresh link, and the error stays until a new code is typed
        if (ended || (screen.rejected && this.submitted)) {
          if (!this.checkedAfterEnd) {
            this.checkedAfterEnd = true
            const s = await this.d.status()
            if (this.needExit ? s === 'in' && (await this.provedSignIn(pty)) : s === 'in') return this.finish()
            // not signed in, or not known to be (a status check that timed out or crashed): the same way on, so a dead
            // login never sits on its old link. An idle one is started again with the backoff, and ends as login_ended
            // after IDLE_LOGINS starts; one that took a code starts afresh at once.
            if (this.cancelled) continue
            pty.kill()
            if (this.submitted) this.error = 'wrong_code'
            this.attempt += 1
            const idle = !this.submitted
            if (idle && ++this.idleDeaths >= IDLE_LOGINS) {
              this.state = { phase: 'failed', why: 'login_ended' }
              return
            }
            this.state = { phase: 'waiting', url: null, wantsCode: false, error: this.error, attempt: this.attempt }
            if (idle) await this.pause((this.d.respawnMs ?? RESPAWN_MS) * 2 ** (this.idleDeaths - 1), deadline)
            if (this.cancelled || Date.now() >= deadline) continue
            if (!this.begin()) {
              this.state = { phase: 'failed', why: 'login_ended' }
              return
            }
            continue
          }
        }
        // a login that follows a report, still alive, whose credentials changed after the code: accepted without waiting for the hung-login
        // kill, once the probe says signed in; the login is ended here
        if (
          this.needExit &&
          this.submitted &&
          pty.alive() &&
          !this.rejectedSeen &&
          Date.now() - this.lastStatusAt >= 2000
        ) {
          const now = this.d.tokenStamp ? await this.d.tokenStamp() : null
          if (now !== null && this.stampAtSubmit !== null && now !== this.stampAtSubmit) {
            this.lastStatusAt = Date.now()
            if ((await this.d.status()) === 'in') {
              pty.kill()
              return this.finish()
            }
          }
        }
        // after a code, ask Claude every couple of seconds (a login that took it may not have ended yet)
        if (!this.needExit && this.submitted && Date.now() - this.lastStatusAt >= 2000) {
          this.lastStatusAt = Date.now()
          if ((await this.d.status()) === 'in') return this.finish()
        }
        // hung on the code: a fresh login, so the owner gets a new link and not a card that never ends
        if (this.submitted && pty.alive() && Date.now() - this.submittedAt >= (this.d.codeWaitMs ?? CODE_WAIT_MS)) {
          if (!this.needExit && (await this.d.status()) === 'in') return this.finish()
          if (this.cancelled) continue
          pty.kill()
          this.error = null
          this.attempt += 1
          this.state = { phase: 'waiting', url: null, wantsCode: false, error: null, attempt: this.attempt }
          if (!this.begin()) {
            this.state = { phase: 'failed', why: 'login_ended' }
            return
          }
          continue
        }
        await Bun.sleep(poll)
      }
    } finally {
      this.pty?.kill()
      this.pty = null
    }
  }

  /**
   * Proof that a login that follows a report really signed in, since the probe says signed in for a stale token: the process ended, a
   * code was typed into THIS login, no rejection was shown after it, and the stamp (credentials file, or the Mac's keychain item date)
   * changed after the code went in. With no readable stamp the proof is exit code 0 with the rest; otherwise the exit code is a hint.
   */
  private async provedSignIn(pty: LoginPty): Promise<boolean> {
    if (pty.alive() || !this.submitted || this.rejectedSeen) return false
    const now = this.d.tokenStamp ? await this.d.tokenStamp() : null
    // no stamp to compare (a Mac whose keychain item is missing or unreadable, or no reader): the exit code is the proof
    if (now === null || this.stampAtSubmit === null) return pty.exitCode?.() === 0
    return now !== this.stampAtSubmit
  }

  /** Waits `ms`, or until the run is cancelled or its time is up. */
  private async pause(ms: number, deadline: number): Promise<void> {
    const end = Math.min(Date.now() + ms, deadline)
    while (!this.cancelled && Date.now() < end) await Bun.sleep(Math.min(this.d.pollMs ?? 250, end - Date.now()))
  }

  /** Claude is signed in: whoever waited starts. Also called by the driver when a typed code turns out to have worked after its login ended. */
  async finish(): Promise<void> {
    this.state = { phase: 'signed_in' }
    await this.d.onSignedIn()
  }

  /**
   * The one place a code goes in. Only while a login is waiting and has asked for a code; one line of printable characters; typed, then
   * Return as a write of its own. Returns once the code is written (the Return follows `returnDelayMs` later, if the login is still there).
   */
  async submitCode(code: string): Promise<SubmitResult> {
    const s = this.state
    const pty = this.pty
    if (s.phase !== 'waiting' || pty === null || !pty.alive()) return { ok: false, reason: 'not_waiting' }
    if (!s.wantsCode) return { ok: false, reason: 'not_asking' }
    const clean = code.trim()
    if (!validCode(clean)) return { ok: false, reason: 'bad_code' }
    const stamp = this.d.tokenStamp ? await this.d.tokenStamp() : null // before the code goes in
    if (!pty.write(clean)) return { ok: false, reason: 'write_failed' }
    this.stampAtSubmit = stamp
    this.submitted = true
    this.idleDeaths = 0 // somebody is there: the idle starts before this code do not count against what follows
    this.submittedAt = Date.now()
    this.codeTyped = true
    this.error = null
    this.checkedAfterEnd = false
    await Bun.sleep(this.d.returnDelayMs ?? 500)
    if (this.pty === pty && pty.alive()) pty.write('\r')
    return { ok: true }
  }
}

export interface SignInDriverDeps {
  spawn: () => LoginPty
  status: () => Promise<'in' | 'out' | 'unknown'>
  /** Main shows it is signed out (first-start sign-in screen, a refused token, or the not-logged-in hint). */
  signedOut: () => boolean
  /** Main's start ended because Claude gave no account report: no sign-in is asked for it, but one that is made starts it. */
  accountUnread?: () => boolean
  /** The thread sessions waiting on a sign-in prompt. */
  signedOutThreads: () => string[]
  /**
   * SDK runtime only: does Claude's own no-call account probe (readiness-account.ts) say this machine is signed in? true / false, or null
   * when it could not say. Present: "signed out" comes from it and never from a terminal screen. Absent (pane Main): the screens decide.
   */
  sdkAccount?: () => Promise<boolean | null>
  /** See SignInDeps.tokenStamp. */
  tokenStamp?: SignInDeps['tokenStamp']
  /** The owner stopped Main: nothing here starts it again. */
  ownerStopped: () => boolean
  restartMain: () => Promise<void>
  /** Main failed to sign in: was that on the login from before the last sign-in, with its restart still to come (MainRuntime)? */
  oldLoginFailed?: () => boolean
  /** The restart of a Main that was at work at the last sign-in, if it is idle now: asked at each tick. */
  renewMain?: () => Promise<void>
  /** 'busy': the session is mid-turn or starting, so it was left alone and is asked again later (SignInDriver.restartLater). */
  restartThread: (id: string) => Promise<void | 'busy'>
  /** The owner closed or stopped this thread: it is owed no card and is never started by a sign-in. Absent: none is known to be. */
  threadClosed?: (id: string) => boolean
  audit: (event: string, fields?: Record<string, string>) => void
  /** A line to the owner (once per spell): the sign-in did not clear what was signed out. */
  tell: (what: 'still_signed_out') => void
  /**
   * Whether a login may be started now. True only while the owner's app can take the code (signin-desk.ts appTakesSignInCode):
   * otherwise a login would only wait for a code that never comes, and the thread line tells them to sign in on the computer.
   */
  startLogins: boolean | (() => boolean)
  /** When the owner last sent something (wall clock, ms), as the bridge reports it; null when it does not say. */
  ownerActiveAt?: () => number | null
  now?: () => number
  pollMs?: number
  returnDelayMs?: number
  limitMs?: number
  respawnMs?: number
}

/** Starts the sign-in when a session needs it, hands out its link, and resumes what waited once Claude is signed in. */
export class SignInDriver {
  private readonly flow: SignInFlow
  private failedAt = 0
  /** Sign-ins in a row, in this signed-out spell, that ended with no code typed. */
  private unattended = 0
  private toldUsedUp = false
  private signedInAt = 0
  /** A restart followed a sign-in and nobody has been seen signed in since: no second restart until that happens. */
  private needsClean = false
  private toldStuck = false
  /** SDK sessions that read `authentication_failed` report here (sdk-thread/auth-expiry.ts); what a sign-in restarts is forgotten afterwards, and a report older than its window lapses (one whose login ran out untaken is in `owed` by then). The probe never clears one. */
  readonly expiry: AuthExpiry
  /** Sessions left alone at a sign-in because they were in a turn, with when: restarted once idle, dropped after the report window. */
  private readonly restartLater = new Map<string, number>()
  private probed: { at: number; value: boolean | null } | null = null
  private pending: Promise<boolean | null> | null = null
  private outCount = 0
  private outSince = 0
  /**
   * Who reported and was promised a start, once a login for them ended untaken (`expiry` forgets a report after its window, before a
   * login's 15 minutes are up). While tries are left they bring the next card; after that they bring none, and the next login the owner
   * takes still starts them. Dropped when a sign-in on the computer is seen, or a thread is closed.
   */
  private owed: { main: boolean; threads: Set<string> } | null = null
  /** The credentials stamp and the account's answer when the last login was started or, if later, a session last failed: what a sign-in changes. */
  private before: { stamp: string | null; status: 'in' | 'out' | 'unknown' } | null = null
  /** A session has failed since `before` was read, so what it holds proves nothing until it is read again. */
  private beforeStale = false
  /** A look is between deciding on a login and starting it (it reads the stamp and the account): no other look starts one or lapses a report. */
  private starting = false
  /** When a sign-in was last looked for on behalf of `owed`. */
  private signInLookAt = 0
  /** Talos is quitting: no login and no restart begins any more, not even from a look that is under way. */
  private quitting = false
  /** Who needed the sign-in when it started, so they are the ones resumed. */
  private needed: { main: boolean; threads: string[] } = { main: false, threads: [] }

  constructor(private readonly d: SignInDriverDeps) {
    this.expiry = new AuthExpiry(() => (d.now ?? Date.now)())
    this.flow = new SignInFlow({
      spawn: d.spawn,
      status: d.status,
      ...(d.tokenStamp ? { tokenStamp: d.tokenStamp } : {}),
      onSignedIn: () => this.resume(),
      ...(d.pollMs !== undefined ? { pollMs: d.pollMs } : {}),
      ...(d.returnDelayMs !== undefined ? { returnDelayMs: d.returnDelayMs } : {}),
      ...(d.limitMs !== undefined ? { limitMs: d.limitMs } : {}),
      ...(d.respawnMs !== undefined ? { respawnMs: d.respawnMs } : {}),
    })
  }

  running(): boolean {
    return this.flow.state.phase === 'waiting'
  }

  settled(): Promise<void> {
    return this.flow.settled()
  }

  /** The link, only while a login is waiting on the owner. */
  link(): string | null {
    const s = this.flow.state
    return s.phase === 'waiting' ? s.url : null
  }

  state(): SignInState {
    return this.flow.state
  }

  /** While a login waits: which one it is, when it gives up, and the first thread that needed it. */
  waiting(): { run: number; endsAtMs: number; thread: string | null } | null {
    if (this.flow.state.phase !== 'waiting') return null
    return { run: this.flow.runs, endsAtMs: this.flow.endsAtMs, thread: this.needed.threads[0] ?? null }
  }

  submitCode(code: string): Promise<SubmitResult> {
    return this.flow.submitCode(code)
  }

  /** Talos is quitting. Final: a look that is still reading the account starts nothing afterwards. */
  cancel(): void {
    this.quitting = true
    this.flow.cancel()
  }

  /** The sessions waiting to be restarted once they are idle (no card and no line: the sign-in already happened). */
  pendingRestarts(): string[] {
    return [...this.restartLater.keys()]
  }

  private async retryPending(): Promise<void> {
    const now = (this.d.now ?? Date.now)()
    for (const [id, since] of [...this.restartLater]) {
      if (this.quitting) return
      if (now - since > REPORT_WINDOW_MS || this.closed(id)) {
        this.restartLater.delete(id)
        this.d.audit('signin_restart_dropped', { thread: id })
      } else if ((await this.d.restartThread(id)) !== 'busy') this.restartLater.delete(id)
    }
  }

  /** Never throws: a failure is audited, and the next tick looks again. */
  async tick(): Promise<void> {
    if (this.quitting) return
    try {
      await this.d.renewMain?.()
      await this.retryPending()
      await this.look()
    } catch (e) {
      this.d.audit('signin_tick_failed', { error: String((e as Error)?.message ?? e) })
    }
  }

  /** A login that ended untaken: counted once, and whoever reported is owed another card (before their report lapses). */
  private noteFailure(): void {
    if (this.flow.state.phase !== 'failed') return
    if (this.failedAt === 0) {
      this.failedAt = (this.d.now ?? Date.now)()
      this.unattended = this.flow.codeTyped ? 0 : this.unattended + 1
      if (this.unattended >= UNATTENDED_TRIES && !this.toldUsedUp) {
        this.toldUsedUp = true
        this.d.audit('signin_tries_used_up', {})
      }
    }
    const { main, threads } = this.expiry.take()
    if (main || threads.length > 0)
      this.owed = {
        main: main || this.owed?.main === true,
        threads: new Set([...(this.owed?.threads ?? []), ...threads]),
      }
  }

  private mayStart(): boolean {
    const may = this.d.startLogins
    return typeof may === 'function' ? may() : may
  }

  private closed(id: string): boolean {
    return this.d.threadClosed?.(id) === true
  }

  /** The owed sessions that may still bring a card: none once the tries are used up. */
  private owedNow(): { main: boolean; threads: string[] } {
    if (!this.owed || this.unattended >= UNATTENDED_TRIES) return { main: false, threads: [] }
    return {
      main: this.owed.main && !this.d.ownerStopped(),
      threads: [...this.owed.threads].filter((id) => !this.closed(id)),
    }
  }

  /** A session has just failed to authenticate. */
  private reported(): boolean {
    return this.expiry.main() || this.expiry.threads().length > 0
  }

  /** A report from a session that may be started: not a Main the owner stopped, not a thread they closed. */
  private reportMayStart(): boolean {
    return (this.expiry.main() && !this.d.ownerStopped()) || this.expiry.threads().some((id) => !this.closed(id))
  }

  /** Reads `before`. A failure that comes in meanwhile makes it stale again. */
  private async readBefore(): Promise<void> {
    this.beforeStale = false
    this.before = { stamp: this.d.tokenStamp ? await this.d.tokenStamp() : null, status: await this.d.status() }
  }

  /**
   * Did somebody sign in since `before`? The account alone cannot say so (it calls an expired token signed in): it has to say signed in
   * AND either the credentials changed or it said signed out before. A session's failure outweighs all that came before it (whatever
   * had changed did not work for it), so only what happens after the last one counts.
   */
  private async signedInSince(): Promise<boolean> {
    if (!this.before || this.beforeStale) return false
    const stamp = this.d.tokenStamp ? await this.d.tokenStamp() : null
    const changed = !!stamp && this.before.stamp !== null && stamp !== this.before.stamp // '': no credentials at all
    if (!changed && this.before.status !== 'out') return false
    return (await this.d.status()) === 'in'
  }

  /**
   * Before the next card, and now and then when none is coming or a code was typed: a sign-in that is seen ends the wait. If the owner
   * typed a code into the last login, that is the sign-in they were promised a start for (the account could not say so in time);
   * otherwise it was made on the computer and is theirs. Either way the lapse is over: its untaken cards do not count against the next
   * one, and that holds for cards no session was owed as well.
   */
  private async settle(now: number, may: boolean): Promise<void> {
    if ((!this.owed && this.unattended === 0) || this.flow.state.phase !== 'failed') return
    const owed = this.owedNow()
    const waited = now - this.failedAt >= NEXT_CARD_MS
    // the tries are used up, a session's report waits, and now the owner is there: they may have signed in on the computer first
    const heardDue =
      may && this.unattended >= UNATTENDED_TRIES && this.reportMayStart() && this.ownerHeardSinceFailure()
    const cardDue = heardDue || (may && waited && (owed.main || owed.threads.length > 0))
    const lookDue = now - this.signInLookAt >= SIGNED_IN_LOOK_MS
    if (!cardDue && !(lookDue && (waited || this.flow.codeTyped || this.unattended >= UNATTENDED_TRIES))) return
    this.signInLookAt = now
    this.starting = true
    try {
      // a session may have failed, or Talos begun to quit, while the answers came in
      if (!(await this.signedInSince()) || this.beforeStale || this.quitting) return
      if (this.flow.codeTyped) {
        this.needed = this.owedNow()
        await this.flow.finish()
      } else {
        this.owed = null
        this.expiry.clear() // every report was made before this sign-in: a later one would have made `before` stale
        this.unattended = 0
        this.toldUsedUp = false
        this.d.audit('signin_done_on_computer', {})
      }
    } finally {
      this.starting = false
    }
  }

  private async look(): Promise<void> {
    // noted before anything can return, and before a report lapses: a login that failed (nobody took its card) always counts
    this.noteFailure()
    if (this.starting) return
    if (this.flow.pid === null && this.flow.state.phase !== 'waiting') {
      this.expiry.lapse()
      for (const id of this.owed?.threads ?? []) if (this.closed(id)) this.owed?.threads.delete(id)
      if (this.owed && !this.owed.main && this.owed.threads.size === 0) this.owed = null
    }
    const now = (this.d.now ?? Date.now)()
    // also while the app cannot take a code: that is when the owner is told to sign in on the computer
    await this.settle(now, this.mayStart())
    if (this.starting) return // another look began while this one settled
    if (this.beforeStale && this.before) {
      this.starting = true
      try {
        await this.readBefore()
      } finally {
        this.starting = false
      }
    }
    if (!this.mayStart()) return
    // a turn's own authentication_failed is the truth: the probe says "signed in" for a token file that is expired or revoked, so it
    // cannot overrule a report. It only judges the flags, and a probe-only "signed out" starts a login but restarts nobody
    const reported = this.reported()
    const flagged = this.d.signedOut() || this.d.signedOutThreads().length > 0
    let main = (this.d.signedOut() || this.expiry.main()) && !this.d.ownerStopped()
    let threads = [...new Set([...this.d.signedOutThreads(), ...this.expiry.threads()])].filter(
      (id) => !this.closed(id),
    )
    let probeOnly = false
    if (this.d.sdkAccount && !reported && this.flow.pid === null && this.flow.state.phase !== 'waiting') {
      const seen = await this.account(now, flagged)
      if (seen === true) {
        main = false
        threads = []
      } else if (seen === false && this.outConfirmed(now) && !this.d.ownerStopped()) probeOnly = true
    }
    this.noteFailure() // a login may have ended while this look waited for an answer
    // a login for a session that failed to authenticate, now or before an untaken card, is never ended by the probe alone
    const needExit = () => this.reported() || (this.owed !== null && this.unattended < UNATTENDED_TRIES)
    this.flow.needExit = needExit()
    const owed = this.owedNow()
    if (!main && threads.length === 0 && !probeOnly && !owed.main && owed.threads.length === 0) {
      // a clean spell: the last sign-in worked, and the next one may start
      this.needsClean = false
      this.toldStuck = false
      return
    }
    const s = this.flow.state
    // after a success, the restart it caused gets two minutes to clear what was signed out. Still signed out after that (a refused token,
    // say): not another login and not another restart, one line instead
    if (this.needsClean) {
      if (now - this.signedInAt < 120_000) return
      if (!this.toldStuck) {
        this.toldStuck = true
        this.d.audit('signin_still_signed_out', {})
        this.d.tell('still_signed_out')
      }
      return
    }
    if (this.starting || this.flow.pid !== null || s.phase === 'waiting') return
    // nobody has typed a code in several tries: no more cards and pushes until the owner has been heard from again
    if (this.unattended >= UNATTENDED_TRIES) {
      if (!this.ownerHeardSinceFailure()) return
      this.unattended = 0
      this.toldUsedUp = false
    } else if (s.phase === 'failed' && now - this.failedAt < NEXT_CARD_MS) return // not a tight loop
    this.starting = true
    try {
      await this.readBefore()
    } finally {
      this.starting = false
    }
    if (this.quitting) return
    const waits = this.owedNow()
    this.flow.needExit = needExit()
    this.failedAt = 0
    // a probe-only login restarts nobody it was not owed to: no session said it was signed out
    this.needed = { main: main || waits.main, threads: [...new Set([...threads, ...waits.threads])] }
    if (this.flow.start())
      this.d.audit('signin_started', {
        main: String(this.needed.main),
        threads: String(this.needed.threads.length),
      })
  }

  /**
   * The probe's answer, with one probe at a time: while one is out the last answer is returned and no second one starts. It is asked
   * again after 15 seconds when something suggests signed out (a flag the probe has not cleared, or its own last "signed out"), and
   * after 5 minutes otherwise, so a stale flag that the probe has cleared does not keep it running every 15 seconds.
   */
  private async account(now: number, flagged: boolean): Promise<boolean | null> {
    const last = this.probed
    if (this.pending) return last?.value ?? null
    const quick = last?.value === false || (flagged && last?.value !== true)
    if (last && now - last.at < (quick ? 15_000 : 300_000)) return last.value
    const run = (async () => {
      try {
        return (await this.d.sdkAccount?.()) ?? null
      } catch {
        return null
      }
    })()
    this.pending = run
    try {
      const value = await run
      const at = (this.d.now ?? Date.now)()
      this.probed = { at, value }
      if (value === false) {
        if (this.outCount === 0) this.outSince = at
        this.outCount += 1
      } else this.outCount = 0
      return value
    } finally {
      this.pending = null
    }
  }

  /** Two "signed out" answers in a row, the first at least 15 seconds before the latest. */
  private outConfirmed(now: number): boolean {
    return this.outCount >= 2 && now - this.outSince >= 15_000
  }

  private ownerHeardSinceFailure(): boolean {
    const heard = this.d.ownerActiveAt?.() ?? null
    return heard !== null && heard > this.failedAt
  }

  /** Could a sign-in card follow a report now? False: no phone to take a code, or the sign-in is spent or backing off. */
  cardCanFollow(): boolean {
    if (!this.mayStart()) return false
    if (this.flow.pid !== null || this.flow.state.phase === 'waiting') return true
    if (this.needsClean) return false
    if (this.unattended >= UNATTENDED_TRIES) return this.ownerHeardSinceFailure()
    if (this.flow.state.phase === 'failed') {
      const owed = this.owedNow()
      if (owed.main || owed.threads.length > 0) return true // the next try comes by itself
      return this.failedAt !== 0 && (this.d.now ?? Date.now)() - this.failedAt >= NEXT_CARD_MS
    }
    return true
  }

  /** The tries are used up and only word from the owner is missing. It may be on its way: their message can fail before it is noted. */
  private waitsForOwner(): boolean {
    return this.mayStart() && !this.needsClean && this.unattended >= UNATTENDED_TRIES
  }

  /** A session (a thread; none: Main) read `authentication_failed`: the line the owner is told, or null when another report already told. */
  expired(thread?: string): ExpiryLine | null {
    if (thread === undefined && this.d.oldLoginFailed?.()) return null // no second card for a sign-in that is already done
    // held for a later login only when a card can follow, now or once the owner is heard from: a 'computer' answer tells the owner to
    // sign in there
    this.beforeStale = true
    this.noteFailure() // a login that has just run out is known before the line is chosen
    const line: ExpiryLine = this.cardCanFollow() ? 'card' : this.waitsForOwner() ? 'card_once_heard' : 'computer'
    const keep = line !== 'computer'
    const first = thread === undefined ? this.expiry.reportMain(keep) : this.expiry.report(thread, keep)
    return first ? line : null
  }

  private async resume(): Promise<void> {
    if (this.quitting) return
    this.unattended = 0
    this.toldUsedUp = false
    this.probed = null
    this.outCount = 0
    this.signedInAt = (this.d.now ?? Date.now)()
    this.needsClean = true
    // who needed it when it started, and whoever signed out while it waited. What expiry reports are taken now is what is forgotten
    // after: a report that comes in during the restarts stays for the next look
    const taken = this.expiry.take()
    const reportedMain = taken.main
    const reportedThreads = taken.threads
    this.owed = null // those of an earlier, untaken card are in `needed`: their promise is kept now
    const down = this.d.signedOut() || this.d.accountUnread?.() === true
    const main = (this.needed.main || down || reportedMain) && !this.d.ownerStopped()
    const threads = [...new Set([...this.needed.threads, ...this.d.signedOutThreads(), ...reportedThreads])].filter(
      (id) => !this.closed(id),
    )
    this.d.audit('signin_done', { main: String(main), threads: String(threads.length) })
    try {
      if (main) await this.d.restartMain()
      for (const id of threads) {
        if (this.quitting) return
        // a thread in a turn is not cut, and may still hold the old token: it is restarted once it is idle
        if ((await this.d.restartThread(id)) === 'busy') this.restartLater.set(id, this.signedInAt)
      }
    } finally {
      this.expiry.clear(taken)
    }
  }
}
