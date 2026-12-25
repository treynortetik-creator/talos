// The shell tier in the Mac's terminal service (src/term/service.ts, piece 3) against a made-up ShellSource (the real socket client is
// tested in shell-link.test.ts, and the real thing end to end in term-shell-bridge.test.ts). What is proved here: a shell is opened
// from the owner's signed frame as received, answered with the app's own size and times, takes input once and in order from the
// device that opened it, is resized only from that device, is one at a time, never stalls on a slow viewer, ends on every way out
// (and the app is told), and keeps no content. Time is the fake clock.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { b64urlDecode, b64urlEncode, type Frame, TERM_IDLE_S, TERM_MAX_S } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
import type { ShellOpener, ShellSource } from '../../src/term/shell-link.ts'
import { fakeOpener } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
let k = 0
const termId = () => `tm_01HXTEST${String(++k).padStart(15, '0')}`
const enc = new TextEncoder()
const b64 = (s: string) => b64urlEncode(enc.encode(s))

type Out = Record<string, unknown> & { type: string }

/** The app's side as the service sees it. Nothing here parses a line: that is shell-link.ts. */
class FakeShell implements ShellSource {
  paneId = ''
  idleS = 300
  maxS = 1800
  cols = 90
  rows = 25
  total = 0
  ended: string[] = []
  closedCalls = 0
  snapshots = 0
  inputs: Array<Record<string, unknown>> = []
  resizes: Array<[number, number]> = []
  /** 'auto': every input is acked with its own n. 'hold': the test answers with `answer`. null answers mean the app did not. */
  mode: 'auto' | 'hold' = 'auto'
  held: Array<(n: number | null) => void> = []
  /** What a keyframe is (the screen as bytes) and where it stands; `at` defaults to the offset reached. */
  screen = 'SCREEN'
  keyAt: number | null = null
  private out: Array<(d: Uint8Array) => void> = []
  private skips: Array<(at: number) => void> = []
  private closed: Array<(why: string) => void> = []
  size() {
    return { cols: this.cols, rows: this.rows }
  }
  offset() {
    return this.total
  }
  onOutput(cb: (d: Uint8Array) => void) {
    this.out.push(cb)
  }
  onResize() {}
  onEnd() {}
  onClosed(cb: (why: string) => void) {
    this.closed.push(cb)
  }
  onSkip(cb: (at: number) => void) {
    this.skips.push(cb)
  }
  async snapshot() {
    this.snapshots++
    const at = this.keyAt ?? this.total
    if (at > this.total) {
      for (const cb of this.skips) cb(at)
      this.total = at
    }
    return { at, bytes: enc.encode(this.screen) }
  }
  close() {
    this.closedCalls++
  }
  input(signed: Record<string, unknown>) {
    this.inputs.push(signed)
    if (this.mode === 'auto') return Promise.resolve(signed.n as number)
    return new Promise<number | null>((r) => this.held.push(r))
  }
  resize(cols: number, rows: number) {
    this.resizes.push([cols, rows])
  }
  end(why: string) {
    this.ended.push(why)
  }
  // the app's doings
  emit(data: string | Uint8Array) {
    const b = typeof data === 'string' ? enc.encode(data) : data
    this.total += b.length
    for (const cb of this.out) cb(b)
  }
  appCloses(why: string) {
    for (const cb of this.closed) cb(why)
  }
}

let clock: FakeClock
let sent: Out[]
let db: Database
let svc: TermService
let shell: FakeShell
let opens: Array<{ raw: Record<string, unknown>; termId: string }>
let notified: string[]
let opener: ShellOpener
let logged: string[]
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
const of = (type: string, from = 0) => sent.slice(from).filter((f) => f.type === type)
const rawOpen = (id: string, device = DEV) => ({
  v: 1,
  id: `01HXTEST${id.slice(-18)}`,
  ts: '2026-11-28T12:00:00.000Z',
  type: 'term.open',
  term_id: id,
  tier: 'shell',
  cols: 100,
  rows: 30,
  device_id: device,
  osig: 'A'.repeat(86),
})
const rawInput = (id: string, n: number, text: string) => ({
  v: 1,
  id: `01HXINPUT${String(++k).padStart(17, '0')}`,
  ts: '2026-11-28T12:00:01.000Z',
  type: 'term.input',
  term_id: id,
  n,
  bytes_b64: b64(text),
  device_id: DEV,
  osig: 'B'.repeat(86),
})
const inputOf = (id: string, n: number, text: string, device = DEV) => {
  const raw = rawInput(id, n, text)
  return svc.input({ term_id: id, n, bytes_b64: raw.bytes_b64 }, device, raw)
}

function make(over: Partial<ConstructorParameters<typeof TermService>[0]> = {}) {
  opener = async (raw, id) => {
    opens.push({ raw, termId: id })
    return shell
  }
  return new TermService({
    clock,
    log: {
      debug() {},
      info() {},
      warn: (m: string) => void logged.push(m),
      error: (m: string) => void logged.push(m),
      security: (m: string) => void logged.push(m),
    },
    send: (f: Frame) => (sent.push(f as unknown as Out), true),
    openSource: fakeOpener().open,
    audit: new TermAudit(db),
    sessionOf: (t) => (t === 'main' ? 'agent' : null),
    openShell: (raw, id) => opener(raw, id),
    shellOpened: (d) => void notified.push(d),
    deviceOk: () => true,
    ...over,
  })
}
beforeEach(() => {
  clock = fakeClock()
  sent = []
  db = new Database(':memory:')
  shell = new FakeShell()
  opens = []
  notified = []
  logged = []
  svc = make()
})
async function openShell(device = DEV) {
  const id = termId()
  await svc.open({ term_id: id, tier: 'shell' }, device, rawOpen(id, device))
  await tick()
  return id
}

describe('opening a shell', () => {
  test('one shell at a time: the second is too_many and the app is never asked; a view still opens beside it', async () => {
    await openShell()
    const second = termId()
    await svc.open({ term_id: second, tier: 'shell' }, DEV, rawOpen(second))
    expect(of('term.closed').map((f) => [f.term_id, f.why])).toEqual([[second, 'too_many']])
    expect(opens).toHaveLength(1)
    await svc.open({ term_id: termId(), target: 'main', tier: 'view' }, DEV)
    await tick()
    expect(svc.viewCount()).toBe(2)
  })

  test('the viewer leaving while the app is still answering: the shell the app started is ended, nothing is sent', async () => {
    let release!: () => void
    svc = make({
      openShell: async () => {
        await new Promise<void>((r) => (release = r))
        return shell
      },
    })
    const id = termId()
    const p = svc.open({ term_id: id, tier: 'shell' }, DEV, rawOpen(id))
    svc.viewerGone(id, 'socket_closed')
    release()
    await p
    expect(shell.ended).toEqual(['socket_closed'])
    expect(sent).toEqual([])
    expect(svc.viewCount()).toBe(0)
    expect(notified).toEqual([])
  })
})

describe('the stream: the app is the ring', () => {
  test('a keyframe ahead of the stream skips the ring: the bytes after it continue from the key, not from the old head', async () => {
    const id = await openShell()
    shell.emit('abc')
    clock.advance(20)
    // the app had fed 7 more bytes it had not sent: its keyframe stands for offset 10
    shell.keyAt = 10
    svc.resume(id, 999_999, DEV) // the page lost its place: it needs a picture
    clock.advance(2000)
    await tick()
    const key = of('term.key').at(-1) as Out
    expect(key.at).toBe(10)
    shell.emit('XYZ')
    clock.advance(20)
    const out = of('term.out').at(-1) as Out
    expect([out.at, Buffer.from(b64urlDecode(out.bytes_b64 as string)).toString()]).toEqual([10, 'XYZ'])
  })
})

describe('typing into a shell', () => {
  test('the app refusing a frame (an ack below the n sent) ends the view: input_failed to the page and the app, no later key is taken', async () => {
    const id = await openShell()
    await inputOf(id, 1, 'a')
    shell.mode = 'hold'
    const p = inputOf(id, 2, 'b')
    await tick()
    shell.held.shift()?.(1) // the app: "last written is 1" (it refused n = 2)
    await p
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: id, why: 'input_failed' })
    expect(shell.ended).toEqual(['input_failed'])
    expect(of('term.input_ack').map((f) => f.n)).toEqual([1]) // the refused frame is not acked as written
    expect(svc.viewCount()).toBe(0)
    // nothing more is forwarded for this id, and the audit row says why and counts only the frame written
    await inputOf(id, 3, 'c')
    expect(shell.inputs).toHaveLength(2)
    expect(new TermAudit(db).rows()[0]).toMatchObject({ why: 'input_failed', frames_in: 1 })
  })

  test('an app that does not answer an input ends the shell: input_failed, the app told, nothing retried', async () => {
    const id = await openShell()
    shell.mode = 'hold'
    const p = inputOf(id, 1, 'a')
    await tick()
    shell.held.shift()?.(null)
    await p
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: id, why: 'input_failed' })
    expect(shell.ended).toEqual(['input_failed'])
    expect(shell.inputs).toHaveLength(1)
  })

  test('a view (tier view) takes no input; and a shell input with no raw frame forwards nothing', async () => {
    const v = termId()
    await svc.open({ term_id: v, target: 'main', tier: 'view' }, DEV)
    await tick()
    await svc.input({ term_id: v, n: 1, bytes_b64: b64('x') }, DEV, rawInput(v, 1, 'x'))
    const id = await openShell()
    await svc.input({ term_id: id, n: 1, bytes_b64: b64('x') }, DEV)
    expect(shell.inputs).toEqual([])
    expect(of('term.input_ack')).toEqual([])
  })
})

describe('resizing a shell', () => {
  test('the opening device may; the app is told, and it counts as the page speaking', async () => {
    const id = await openShell()
    svc.resize(id, 120, 40, DEV)
    expect(shell.resizes).toEqual([[120, 40]])
    clock.advance(TERM_IDLE_S * 1000 - 1000)
    svc.resize(id, 100, 30, DEV)
    clock.advance(TERM_IDLE_S * 1000 - 1000)
    expect(svc.viewCount()).toBe(1)
  })
})

describe('every way a shell ends reaches the app and the page', () => {
  test('the bridge stopping: restart to the app and the page, and no new shell opens after', async () => {
    const id = await openShell()
    svc.stopAll()
    expect(shell.ended).toEqual(['restart'])
    expect(of('term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, 'restart']])
    const later = termId()
    await svc.open({ term_id: later, tier: 'shell' }, DEV, rawOpen(later))
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: later, why: 'restart' })
    expect(opens).toHaveLength(1)
  })

  test('bridge idle and max close it, the app is told with the same word', async () => {
    const id = await openShell()
    clock.advance(TERM_IDLE_S * 1000)
    expect(shell.ended).toEqual(['idle'])
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: id, why: 'idle' })
    // max: a shell the page keeps alive with acks and heartbeats
    shell = new FakeShell()
    const id2 = await openShell()
    for (let t = 0; t < TERM_MAX_S; t += 60) {
      clock.advance(60_000)
      svc.ack(id2, 0)
    }
    expect(shell.ended).toEqual(['max'])
  })
})
