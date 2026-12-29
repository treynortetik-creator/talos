// The terminal view in fake mode (VITE_FAKE=1): a made-up tmux pane that plays what the Mac's bridge would send, so the screen and its
// browser tests run with no relay. The offsets start well above zero, as they do on a Mac that has been running a while; the pane
// keeps everything it printed, so a resume from any offset it has is answered with the bytes, and one from beyond it with a picture.
// A test drives it through `client.fakeTerm`: `say` prints, `end` closes the view. For a type view
// it behaves as the Mac does: a term.input is written only when its n is the next, and a duplicate or a gap writes nothing and is
// answered with the last n written. `typed` is everything it wrote (what the pane received); nothing is kept past the client.
import { b64urlEncode } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { TermClient } from './termClient.ts'

const enc = new TextEncoder()
const START_AT = 5_000

/** What the demo pane shows when a view opens: a Claude Code session's last screen, colours and all. */
export const DEMO_SCREEN = [
  '\x1b[1;32m⏺\x1b[0m Reading apps/web/src/lib/socket-connection.ts',
  '  \x1b[2m⎿  Read 339 lines\x1b[0m',
  '',
  '\x1b[1;32m⏺\x1b[0m The handshake timer clears on ready. Running the socket tests.',
  '',
  '\x1b[1;32m⏺\x1b[0m Bash(pnpm exec vitest run --project web test/socket-*)',
  '  \x1b[2m⎿\x1b[0m  \x1b[32m✓\x1b[0m test/socket-handshake-timeout.test.ts (27)',
  '     \x1b[32m✓\x1b[0m test/socket-probe.test.ts (56)',
  '     Test Files  \x1b[1m2 passed\x1b[0m (2)',
  '',
  '\x1b[1;32m⏺\x1b[0m Both green. Committing on the branch.',
  '',
  '\x1b[33m✻ Thinking…\x1b[0m (14s · esc to interrupt)',
]

export type FakeTerm = TermClient & {
  /** Every frame this page sent about the view, in order (`term.open`, `term.resume`, `term.close`, `term.ack`). */
  readonly sent: Array<Record<string, unknown>>
  /** The pane prints `text`. */
  say(text: string): void
  /** The view ends. */
  end(why: string): void
  /** The offset the pane has reached. */
  readonly total: number
  /** What the pane received as typing, in order, as text (a test reads it; the real Mac keeps nothing). */
  readonly typed: string
  /** While true the Mac writes what it is sent but does not ack (a slow Mac, or a dead one). */
  holdAcks: boolean
  /** The next input is refused on the way with this error code (default bad_frame): not written, and an error names it. */
  failNextInput(code?: string): void
  /** The tier the fake Mac answers a type or shell open with (a test sets 'view': an older Mac). */
  answerTier: 'view' | 'type' | 'shell' | null
}

export function createFakeTerm(d: {
  emit(type: string, fields: Record<string, unknown>): void
  macOnline(): boolean
}): FakeTerm {
  const sent: Array<Record<string, unknown>> = []
  let log = new Uint8Array(0)
  const base = START_AT // the offset of log[0]
  let open: string | null = null
  let size = { cols: 100, rows: 28 }
  let tier: 'view' | 'type' | 'shell' = 'view'
  let lastN = 0
  const typed: number[] = []
  let hold = false
  let failNext: string | null = null
  let answerTier: 'view' | 'type' | 'shell' | null = null

  const total = () => base + log.length
  const screen = () =>
    enc.encode(`\x1b[0m\x1b[H\x1b[2J\x1b[3J${DEMO_SCREEN.join('\r\n')}\x1b[0m\x1b[${DEMO_SCREEN.length};1H`)
  const key = () => d.emit('term.key', { term_id: open, at: total(), bytes_b64: b64urlEncode(screen()) })
  const opened = () =>
    d.emit('term.opened', { term_id: open, tier, cols: size.cols, rows: size.rows, idle_s: 600, max_s: 3600 })
  const out = (from: number) => {
    const bytes = log.subarray(from - base)
    for (let i = 0; i < bytes.length; i += 16 * 1024)
      d.emit('term.out', { term_id: open, at: from + i, bytes_b64: b64urlEncode(bytes.subarray(i, i + 16 * 1024)) })
  }

  return {
    sent,
    get total() {
      return total()
    },
    get typed() {
      return new TextDecoder().decode(Uint8Array.from(typed))
    },
    get holdAcks() {
      return hold
    },
    set holdAcks(v: boolean) {
      hold = v
    },
    get answerTier() {
      return answerTier
    },
    set answerTier(v) {
      answerTier = v
    },
    failNextInput(code = 'bad_frame') {
      failNext = code
    },
    async input(termId, n, bytes, hooks) {
      if (!d.macOnline()) throw new TalosClientError('mac_offline', 'your Mac is offline')
      // the page's frame as the Mac would see it: nothing but counts is recorded here, and the bytes only as what the pane received
      sent.push({ type: 'term.input', term_id: termId, n, bytes_b64: b64urlEncode(bytes) })
      await Promise.resolve()
      if (failNext) {
        const code = failNext
        failNext = null
        hooks.refused(code, n)
        return { done() {} }
      }
      if (termId !== open || tier === 'view') return { done() {} }
      const ack = (at: number) => {
        if (!hold) d.emit('term.input_ack', { term_id: termId, n: at })
      }
      if (n !== lastN + 1) {
        ack(lastN)
        return { done() {} }
      }
      lastN = n
      typed.push(...bytes)
      ack(n)
      return { done() {} }
    },
    async open({ termId, target, cols, rows, tier: t = 'view' }) {
      if (!d.macOnline()) throw new TalosClientError('mac_offline', 'your Mac is offline')
      // a shell open has no target, as on the wire
      sent.push({ type: 'term.open', term_id: termId, tier: t, ...(t === 'shell' ? {} : { target }), cols, rows })
      open = termId
      tier = answerTier ?? t
      lastN = 0
      await Promise.resolve()
      opened()
      key()
    },
    async resume(termId, from) {
      sent.push({ type: 'term.resume', term_id: termId, from })
      if (termId !== open) return
      if (from >= base && from <= total()) out(from)
      else key()
    },
    async resize(termId, cols, rows) {
      if (!d.macOnline()) throw new TalosClientError('mac_offline', 'your Mac is offline')
      sent.push({ type: 'term.resize', term_id: termId, cols, rows })
      if (termId === open && tier === 'shell') size = { cols, rows } // the Mac app's shell takes the owner's window
    },
    async close(termId) {
      sent.push({ type: 'term.close', term_id: termId })
      if (termId === open) open = null
    },
    ack(termId, upto) {
      sent.push({ type: 'term.ack', term_id: termId, upto })
    },
    say(text) {
      const b = enc.encode(text)
      const at = total()
      const next = new Uint8Array(log.length + b.length)
      next.set(log)
      next.set(b, log.length)
      log = next
      if (open) out(at)
    },
    end(why) {
      if (!open) return
      const id = open
      open = null
      d.emit('term.closed', { term_id: id, why })
    },
  }
}
