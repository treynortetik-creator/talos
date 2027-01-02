// A voice command kept running between pieces (TALOS_APP_TTS_SERVE=1): a model that loads in seconds loads once, not once per
// piece. Only an optimisation: anything that goes wrong (no ready line, a crash, a timeout, an error answer, a line that is not
// the answer) makes that piece run the plain way, one command per piece, and read aloud never depends on it. One piece is made at a
// time: a second one waits for its turn, it never starts another process (a second copy would load the model again).
//
// The contract, for any command that wants it: started as the command with its `{out}` and `{text}` arguments left out and
// `--serve` added; it prints a line `ready` once it can take work; then for each line it reads on stdin, a JSON object
// {"id": "<request id>", "out": "<file to write>", "text": "<what to say>"}, it writes the file and answers one line:
// `ok <id>`, or `error <id> <why>`. It stops when stdin closes. It runs in a process group of its own (killed as a group), with
// the same environment as a plain run. Any other line in answer to a request is a fault: the process is stopped.
// A request may carry `"raw": true`: write the samples as they are, 16-bit mono WAV whatever the name says, cut of the quiet at
// both ends, with no change of level. Talos lays the pieces of one message after each other and encodes once. A command that does
// not know the field writes what it always did; Talos then reads that file as it comes (one piece, as before).
// A request may carry `"ahead": true`: nobody asked for this yet; never use a paid backup for it. Talos sends it only when the owner
// said the command costs nothing (TALOS_APP_TTS_FREE=1), and runs no plain command for it when this process is not there.
import type { Subprocess } from 'bun'
import type { BridgeEnv } from '../config.ts'
import type { SayOpts } from '../tts.ts'

/** How long a starting process may take to say `ready` (loading a model), at most. */
export const SERVE_READY_MS = 60_000
/** A process with no work for this long is stopped, so a model does not sit in memory all night (it loads in under a second, but a press should not wait for that). */
export const SERVE_IDLE_MS = 60 * 60_000
/** After this many failures in a row the warm process is not tried again for SERVE_BACKOFF_MS. */
const MAX_FAILURES = 2
export const SERVE_BACKOFF_MS = 10 * 60_000

type Log = { warn(m: string, d?: Record<string, unknown>): void; info(m: string, d?: Record<string, unknown>): void }

/** Made; or not to be made at all (the bridge is stopping); null: run this piece the plain way. */
export type ServeAnswer = { ok: true } | { ok: false; reason: string }

/** The argv that starts the command in serve mode: placeholder arguments left out, `--serve` added. */
export function serveArgv(cmd: string[]): string[] {
  return [...cmd.filter((a) => !/\{(out|text|in)\}/.test(a)), '--serve']
}

const STOPPED: ServeAnswer = { ok: false, reason: 'the bridge is stopping' }
const CUT: ServeAnswer = { ok: false, reason: 'stopped' }

export class TtsServer {
  private proc: Subprocess<'pipe', 'pipe', 'ignore'> | null = null
  private ready: Promise<boolean> | null = null
  private lines: string[] = []
  private wake: (() => void) | null = null
  /** The piece being made, and the ones waiting: each waits for the one before it. */
  private tail: Promise<void> = Promise.resolve()
  private failures = 0
  private offUntil = 0
  private idle: ReturnType<typeof setTimeout> | null = null
  private closed = false
  /** The caller stopped the piece being made: its process was ended on purpose, which is no fault of the command. */
  private cut = false
  private seq = 0

  constructor(
    private env: Pick<BridgeEnv, 'ttsCmd' | 'ttsTimeoutS' | 'ttsServe'>,
    private log: Log,
    private now: () => number = Date.now,
    private readyMs = SERVE_READY_MS,
  ) {}

  /** Whether a piece may be sent here now (set up and not backing off). */
  usable(): boolean {
    return Boolean(this.env.ttsServe && this.env.ttsCmd && !this.closed && this.now() >= this.offUntil)
  }

  /**
   * Makes one piece, after the ones asked for before it. null: not made here (the caller runs the command the plain way).
   * `signal` stops it: a request cannot be taken back, so the process is ended, and the next piece starts a new one.
   */
  async say(text: string, out: string, signal?: AbortSignal, o: SayOpts = {}): Promise<ServeAnswer | null> {
    const before = this.tail
    let leave: () => void = () => {}
    this.tail = new Promise<void>((r) => (leave = r))
    await before
    try {
      return await this.makeNow(text, out, signal, o)
    } finally {
      leave()
    }
  }

  private async makeNow(
    text: string,
    out: string,
    signal: AbortSignal | undefined,
    o: SayOpts,
  ): Promise<ServeAnswer | null> {
    if (this.closed) return STOPPED
    if (signal?.aborted) return CUT
    if (!this.usable()) return null
    this.cut = false
    this.clearIdle()
    const onAbort = () => {
      this.cut = true
      this.kill()
      this.wake?.()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const notMade = () => (this.closed ? STOPPED : this.cut ? CUT : null)
    try {
      if (!(await this.start())) return notMade()
      const p = this.proc
      if (!p) return notMade()
      const id = `r${++this.seq}`
      this.lines = [] // anything printed before this request is not its answer
      o.began?.()
      p.stdin.write(
        `${JSON.stringify({ id, out, text, ...(o.raw ? { raw: true } : {}), ...(o.ahead ? { ahead: true } : {}) })}\n`,
      )
      p.stdin.flush()
      const line = await this.nextLine(this.env.ttsTimeoutS * 1000)
      if (this.closed || this.cut) return notMade() // stopped while the piece was being made: nothing more is started
      if (line === null) {
        // gone mid-piece (a crash) or no answer in time (hung: stopped): this piece runs the plain way
        this.fail(this.proc === p ? 'no answer in time' : 'exited')
        return null
      }
      const m = /^(ok|error) (\S+)(?: (.*))?$/.exec(line.trim())
      if (!m || m[2] !== id) {
        this.fail('an answer that is not for this piece')
        return null
      }
      if (m[1] === 'ok') {
        this.failures = 0
        return { ok: true }
      }
      // the command is alive and said why it could not: this piece runs the plain way, the process stays
      this.log.warn('read aloud: the warm voice command could not make a piece; one command for it', {
        reason: (m[3] ?? '').slice(0, 200),
      })
      return null
    } catch (e) {
      this.fail((e as Error).message)
      return notMade()
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.armIdle()
    }
  }

  /** Stops the process (bridge shutdown). Nothing starts again afterwards. */
  stop(): void {
    this.closed = true
    this.kill()
  }

  /** The engine or voice behind this command changed: the running process (which holds the old one) ends; the next piece starts a fresh one. */
  recycle(): void {
    this.failures = 0
    this.offUntil = 0
    this.kill()
  }

  private start(): Promise<boolean> {
    if (this.proc && this.ready) return this.ready
    const argv = serveArgv(this.env.ttsCmd ?? [])
    let p: Subprocess<'pipe', 'pipe', 'ignore'>
    try {
      p = Bun.spawn(argv, { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', detached: true })
    } catch {
      this.fail('could not start')
      return Promise.resolve(false)
    }
    this.proc = p
    this.lines = []
    void this.pump(p)
    void p.exited.then(() => {
      if (this.proc === p) {
        this.proc = null
        this.ready = null
        this.clearIdle()
        // The wrapper can exit while a converter is still running in its group.
        this.killProcess(p)
        this.wake?.()
      }
    })
    this.ready = this.nextLine(this.readyMs).then((l) => {
      if (l?.trim() === 'ready') {
        this.log.info('read aloud: voice command kept warm')
        return true
      }
      this.fail(l === null ? 'no ready line' : 'unexpected first line')
      return false
    })
    return this.ready
  }

  private async pump(p: Subprocess<'pipe', 'pipe', 'ignore'>): Promise<void> {
    const dec = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of p.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true })
        if (buf.length > 1_000_000) buf = buf.slice(-1000) // a chatty command must not grow memory
        let i = buf.indexOf('\n')
        while (i >= 0) {
          if (this.proc === p) this.lines.push(buf.slice(0, i))
          buf = buf.slice(i + 1)
          i = buf.indexOf('\n')
        }
        if (this.proc === p) this.wake?.()
      }
    } catch {
      // the process went away: `exited` says so
    }
  }

  /** The next line the process prints, or null at the limit or when it exits. */
  private async nextLine(limitMs: number): Promise<string | null> {
    const until = this.now() + limitMs
    for (;;) {
      const l = this.lines.shift()
      if (l !== undefined) return l
      if (!this.proc) return null
      const left = until - this.now()
      if (left <= 0) return null
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(left, 1000))
        this.wake = () => {
          clearTimeout(t)
          resolve()
        }
      })
      this.wake = null
    }
  }

  private fail(why: string): void {
    if (this.cut) return // ended on purpose (onAbort)
    this.failures++
    this.log.warn('read aloud: warm voice command failed; pieces run one command each', { reason: why })
    if (this.failures >= MAX_FAILURES) {
      this.offUntil = this.now() + SERVE_BACKOFF_MS
      this.failures = 0
    }
    this.kill()
  }

  private kill(): void {
    this.clearIdle()
    const p = this.proc
    this.proc = null
    this.ready = null
    this.lines = []
    if (p) this.killProcess(p)
  }

  private killProcess(p: Subprocess<'pipe', 'pipe', 'ignore'>): void {
    try {
      p.stdin.end()
    } catch {
      // already closed
    }
    try {
      process.kill(-p.pid, 'SIGKILL') // the whole group: a wrapper script's model process too
    } catch {
      try {
        p.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
  }

  private armIdle(): void {
    this.clearIdle()
    if (!this.proc || this.closed) return
    this.idle = setTimeout(() => this.kill(), SERVE_IDLE_MS)
    ;(this.idle as { unref?: () => void }).unref?.()
  }

  private clearIdle(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
  }
}
