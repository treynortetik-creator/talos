import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { b64urlEncode, type Frame, TERM_IDLE_S, TERM_MAX_S } from '@talos-app/protocol'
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
  ended: string[] = []
  inputs: Array<Record<string, unknown>> = []
  held: Array<(n: number | null) => void> = []
  size() {
    return { cols: this.cols, rows: this.rows }
  }
  offset() {
    return 0
  }
  onOutput() {}
  onResize() {}
  onEnd() {}
  onClosed() {}
  onSkip() {}
  async snapshot() {
    return { at: 0, bytes: enc.encode('SCREEN') }
  }
  close() {}
  input(signed: Record<string, unknown>) {
    this.inputs.push(signed)
    return new Promise<number | null>((r) => this.held.push(r))
  }
  resize() {}
  end(why: string) {
    this.ended.push(why)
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
const inputOf = (id: string, n: number, text: string) => {
  const input = { term_id: id, n, bytes_b64: b64(text) }
  return svc.input(input, DEV, { ...input, type: 'term.input', device_id: DEV })
}

function make(over: Partial<ConstructorParameters<typeof TermService>[0]> = {}) {
  opener = async (raw, id) => {
    opens.push({ raw, termId: id })
    return shell
  }
  return new TermService({
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    send: (f: Frame) => {
      sent.push(f as unknown as Out)
      return true
    },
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

describe('typing into a shell', () => {
  test('an app that does not answer an input ends the shell: input_failed, the app told, nothing retried', async () => {
    const id = await openShell()
    const p = inputOf(id, 1, 'a')
    await tick()
    shell.held.shift()?.(null)
    await p
    expect(of('term.closed').at(-1)).toMatchObject({ term_id: id, why: 'input_failed' })
    expect(shell.ended).toEqual(['input_failed'])
    expect(shell.inputs).toHaveLength(1)
  })
})

describe('every way a shell ends reaches the app and the page', () => {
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
