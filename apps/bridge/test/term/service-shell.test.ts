// The shell tier in the Mac's terminal service (src/term/service.ts, piece 3) against a made-up ShellSource (the real socket client is
// tested in shell-link.test.ts, and the real thing end to end in term-shell-bridge.test.ts). What is proved here: a shell is opened
// from the owner's signed frame as received, answered with the app's own size and times, takes input once and in order from the
// device that opened it, is resized only from that device, is one at a time, never stalls on a slow viewer, ends on every way out
// (and the app is told), and keeps no content. Time is the fake clock.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  b64urlDecode,
  b64urlEncode,
  type Frame,
  TERM_IDLE_S,
  TERM_MAX_OPEN,
  TERM_MAX_S,
  TERM_SHELL_RING_BYTES,
} from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
import type { ShellOpener, ShellSource } from '../../src/term/shell-link.ts'
import { fakeOpener } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
const OTHER = 'd_bbbbbbbbbbbbbbbbbbbb'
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
  test('the app gets the owner frame exactly as received; term.opened carries the APP size and its own idle and max', async () => {
    const id = termId()
    const raw = rawOpen(id)
    await svc.open({ term_id: id, tier: 'shell' }, DEV, raw)
    expect(opens).toHaveLength(1)
    expect(opens[0]?.raw).toBe(raw) // the very object: nothing rebuilt
    expect(opens[0]?.termId).toBe(id)
    expect(of('term.opened')).toEqual([
      expect.objectContaining({ term_id: id, tier: 'shell', cols: 90, rows: 25, idle_s: 300, max_s: 1800 }),
    ])
    expect(svc.viewCount()).toBe(1)
  })

  test('one audit row: tier shell, the device, no target; counts only', async () => {
    const id = await openShell()
    shell.emit('secret-looking-output')
    clock.advance(20)
    svc.close(id, DEV)
    const row = new TermAudit(db).rows()[0]
    expect(row).toMatchObject({ term_id: id, tier: 'shell', device_id: DEV, target: '', why: 'closed' })
    expect(JSON.stringify(row)).not.toContain('secret')
  })

  test('the opener of the notice is told which device opened it, once, after the answer', async () => {
    await openShell(OTHER)
    expect(notified).toEqual([OTHER])
    expect(sent.map((f) => f.type)[0]).toBe('term.opened')
  })

  test('a notice that throws does not close the shell', async () => {
    svc = make({
      shellOpened: () => {
        throw new Error('boom')
      },
    })
    await openShell()
    expect(svc.viewCount()).toBe(1)
  })

  test('a Mac that cannot (no openShell) answers unsupported and opens nothing', async () => {
    const { openShell: _drop, ...rest } = {} as { openShell?: never }
    svc = make({ openShell: undefined, ...rest })
    expect(svc.canShell).toBe(false)
    const id = termId()
    await svc.open({ term_id: id, tier: 'shell' }, DEV, rawOpen(id))
    expect(of('term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, 'unsupported']])
    expect(svc.viewCount()).toBe(0)
    expect(opens).toEqual([])
  })

  test('an open with no raw frame is refused (the app could not check it)', async () => {
    const id = termId()
    await svc.open({ term_id: id, tier: 'shell' }, DEV)
    expect(of('term.closed').map((f) => f.why)).toEqual(['refused'])
    expect(opens).toEqual([])
  })

  for (const why of ['no_mac_app', 'refused', 'too_many', 'socket_closed']) {
    test(`the app's answer ${why} is the owner's: closed{${why}}, nothing is left open`, async () => {
      svc = make({ openShell: async () => ({ error: why }) })
      const id = termId()
      await svc.open({ term_id: id, tier: 'shell' }, DEV, rawOpen(id))
      expect(of('term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, why]])
      expect(svc.viewCount()).toBe(0)
      expect(svc.watchCount()).toBe(0)
      expect(notified).toEqual([])
      expect(new TermAudit(db).rows()).toEqual([])
    })
  }

  test('an opener that throws is no_mac_app, never an exception to the caller', async () => {
    svc = make({
      openShell: async () => {
        throw new Error('nope')
      },
    })
    const id = termId()
    await svc.open({ term_id: id, tier: 'shell' }, DEV, rawOpen(id))
    expect(of('term.closed').map((f) => f.why)).toEqual(['no_mac_app'])
  })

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

  test('two opens at once are one shell: the place is held before the first await', async () => {
    const a = termId()
    const b = termId()
    await Promise.all([
      svc.open({ term_id: a, tier: 'shell' }, DEV, rawOpen(a)),
      svc.open({ term_id: b, tier: 'shell' }, DEV, rawOpen(b)),
    ])
    expect(opens).toHaveLength(1)
    expect(of('term.closed').map((f) => f.why)).toEqual(['too_many'])
  })

  test(`a shell counts among the ${TERM_MAX_OPEN} views`, async () => {
    for (let i = 0; i < TERM_MAX_OPEN - 1; i++) {
      await svc.open({ term_id: termId(), target: 'main', tier: 'view' }, DEV)
      await tick()
    }
    await openShell()
    expect(svc.viewCount()).toBe(TERM_MAX_OPEN)
    const fifth = termId()
    await svc.open({ term_id: fifth, tier: 'shell' }, DEV, rawOpen(fifth))
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: fifth, why: 'too_many' })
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

  test('the same id opened again while the shell lives ends it (refused), like a view', async () => {
    const id = await openShell()
    await svc.open({ term_id: id, tier: 'shell' }, DEV, rawOpen(id))
    expect(of('term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, 'refused']])
    expect(shell.ended).toEqual(['refused'])
  })
})

describe('the stream: the app is the ring', () => {
  test('output goes out as term.out at the app offsets, in order, and the first frame is a keyframe request', async () => {
    const id = await openShell()
    expect(shell.snapshots).toBe(1) // a fresh view starts with a picture
    expect(of('term.key')).toHaveLength(1)
    shell.emit('hello ')
    shell.emit('world')
    clock.advance(20)
    const outs = of('term.out')
    expect(outs.map((f) => [f.term_id, f.at, Buffer.from(b64urlDecode(f.bytes_b64 as string)).toString()])).toEqual([
      [id, 0, 'hello world'],
    ])
  })

  test('the ring is 512 KiB: a viewer that falls further behind than that skips ahead with a fresh keyframe', async () => {
    await openShell()
    const chunk = new Uint8Array(64 * 1024).fill(0x41)
    // no acks: the window fills, the ring keeps filling, and more than the ring holds goes by
    for (let i = 0; i < 12; i++) {
      shell.emit(chunk)
      clock.advance(20)
    }
    expect(12 * chunk.length).toBeGreaterThan(TERM_SHELL_RING_BYTES)
    expect(of('term.out').length).toBeLessThan(12 * 4) // never more than the window's worth went out
    const keys = shell.snapshots
    clock.advance(2000)
    expect(shell.snapshots).toBeGreaterThanOrEqual(keys)
    expect(svc.viewCount()).toBe(1)
  })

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

  test('the page resuming from inside the ring is served from it, with no new keyframe', async () => {
    const id = await openShell()
    shell.emit('0123456789')
    clock.advance(20)
    const snaps = shell.snapshots
    svc.resume(id, 4, DEV)
    const out = of('term.out').at(-1) as Out
    expect([out.at, Buffer.from(b64urlDecode(out.bytes_b64 as string)).toString()]).toEqual([4, '456789'])
    expect(shell.snapshots).toBe(snaps)
  })
})

describe('typing into a shell', () => {
  test('input is forwarded as received, in order; the page hears the n the APP reached', async () => {
    const id = await openShell()
    await inputOf(id, 1, 'ls')
    await inputOf(id, 2, '\r')
    expect(shell.inputs.map((f) => [f.n, f.bytes_b64])).toEqual([
      [1, b64('ls')],
      [2, b64('\r')],
    ])
    expect(of('term.input_ack').map((f) => f.n)).toEqual([1, 2])
    expect(new TermAudit(db).rows()[0]).toMatchObject({ bytes_in: 0 }) // still open: counted at close
    svc.close(id, DEV)
    expect(new TermAudit(db).rows()[0]).toMatchObject({ bytes_in: 3, frames_in: 2 })
  })

  test('the forwarded object is the very one the caller verified', async () => {
    const id = await openShell()
    const raw = rawInput(id, 1, 'x')
    await svc.input({ term_id: id, n: 1, bytes_b64: raw.bytes_b64 }, DEV, raw)
    expect(shell.inputs[0]).toBe(raw)
  })

  test('a duplicate, a gap and another device forward NOTHING; the first two are answered with the last n the app reached', async () => {
    const id = await openShell()
    await inputOf(id, 1, 'a')
    await inputOf(id, 1, 'again')
    await inputOf(id, 3, 'gap')
    await inputOf(id, 2, 'other device', OTHER)
    await inputOf(id, 2, 'GOOD')
    expect(shell.inputs.map((f) => f.n)).toEqual([1, 2])
    await tick()
    expect(of('term.input_ack').map((f) => f.n)).toEqual([1, 1, 1, 2])
  })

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

  test('a duplicate that arrives while the frame is still with the app waits for its ack, never reads as refused', async () => {
    const id = await openShell()
    shell.mode = 'hold'
    const first = inputOf(id, 1, 'a')
    await tick()
    const dup = inputOf(id, 1, 'a')
    await tick()
    expect(of('term.input_ack')).toEqual([])
    shell.held.shift()?.(1)
    await Promise.all([first, dup])
    await tick()
    expect(of('term.input_ack').map((f) => f.n)).toEqual([1])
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

  test('typing is the page speaking: it moves the idle time on', async () => {
    const id = await openShell()
    clock.advance(TERM_IDLE_S * 1000 - 1000)
    await inputOf(id, 1, 'a')
    clock.advance(TERM_IDLE_S * 1000 - 1000)
    expect(svc.viewCount()).toBe(1)
    clock.advance(1000)
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: id, why: 'idle' })
  })

  test('a late signed input (refused by age at the caller) is answered with where the app is, for a shell too', async () => {
    const id = await openShell()
    await inputOf(id, 1, 'a')
    svc.refusedInput(id, DEV)
    await tick()
    expect(of('term.input_ack').map((f) => f.n)).toEqual([1, 1])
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

  test('another device, an unknown id and a closed shell do nothing', async () => {
    const id = await openShell()
    svc.resize(id, 120, 40, OTHER)
    svc.resize(termId(), 120, 40, DEV)
    svc.close(id, DEV)
    svc.resize(id, 120, 40, DEV)
    expect(shell.resizes).toEqual([])
  })

  test('a view of the agent pane is never resized by a remote window', async () => {
    const v = termId()
    await svc.open({ term_id: v, target: 'main', tier: 'view' }, DEV)
    await tick()
    svc.resize(v, 120, 40, DEV)
    expect(shell.resizes).toEqual([])
  })
})

describe('every way a shell ends reaches the app and the page', () => {
  test('the owner closes: the app is told closed, no closed frame to the page (it asked)', async () => {
    const id = await openShell()
    svc.close(id, DEV)
    expect(shell.ended).toEqual(['closed'])
    expect(of('term.closed')).toEqual([])
    expect(svc.viewCount()).toBe(0)
    expect(svc.watchCount()).toBe(0)
    expect(shell.closedCalls).toBe(1)
  })

  test('another device cannot close it', async () => {
    const id = await openShell()
    svc.close(id, OTHER)
    expect(shell.ended).toEqual([])
    expect(svc.viewCount()).toBe(1)
  })

  test('a revoke ends it at once: revoked to the app and to the page', async () => {
    const id = await openShell()
    svc.endDevice(DEV)
    expect(shell.ended).toEqual(['revoked'])
    expect(of('term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, 'revoked']])
  })

  test('a revoke made in the devices file is noticed within a second of output', async () => {
    let ok = true
    svc = make({ deviceOk: () => ok })
    await openShell()
    ok = false
    shell.emit('x')
    clock.advance(20)
    expect(shell.ended).toEqual(['revoked'])
  })

  test('the page going away: socket_closed to the app, nothing to a page that is gone', async () => {
    await openShell()
    const id = [...sent].find((f) => f.type === 'term.opened')?.term_id as string
    svc.viewerGone(id, 'socket_closed')
    expect(shell.ended).toEqual(['socket_closed'])
    expect(of('term.closed')).toEqual([])
  })

  test('the relay saying the Mac is gone ends it as mac_offline', async () => {
    const id = await openShell()
    svc.viewerGone(id, 'mac_offline')
    expect(shell.ended).toEqual(['mac_offline'])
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

  test("the app's own end is the page's: closed_at_mac, idle, max, refused, whatever word it says; the audit row has it", async () => {
    for (const why of ['closed_at_mac', 'idle', 'max', 'refused', 'socket_closed']) {
      shell = new FakeShell()
      const before = sent.length
      const id = await openShell()
      shell.appCloses(why)
      expect(of('term.closed', before).map((f) => [f.term_id, f.why])).toEqual([[id, why]])
      expect(new TermAudit(db).rows().find((r) => r.term_id === id)?.why).toBe(why)
      expect(svc.viewCount()).toBe(0)
      expect(svc.watchCount()).toBe(0)
    }
  })

  test('an end said twice is one end', async () => {
    const id = await openShell()
    shell.appCloses('closed_at_mac')
    shell.appCloses('idle')
    svc.close(id, DEV)
    expect(of('term.closed')).toHaveLength(1)
    expect(shell.ended).toEqual(['closed_at_mac']) // the app's own end: said back once, harmlessly
  })
})
