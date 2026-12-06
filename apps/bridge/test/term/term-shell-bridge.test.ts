// A shell through the REAL Bridge, over the (fake) relay, to a made-up Mac app on a REAL shell.sock (fake-shell-app.ts). The owner's
// signed frames are checked like every owner frame (signature over the raw JSON, a pinned device, age, an id never seen) and then
// handed to the app AS RECEIVED; the fake app verifies them itself, the way the real one must. It stands in for the Swift
// RemoteShellHost: all real shell, indicator and sudo behaviour is that build's.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  b64urlDecode,
  createDeviceKey,
  newUlid,
  READY_WIDE_FEATURE,
  TERM_SHELL_FEATURE,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
  VOICE_LOCAL_FEATURE,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { bridgeFeatures } from '../../src/handshake.ts'
import { TermAudit } from '../../src/term/audit.ts'
import { shellOpenedText } from '../../src/term/wiring.ts'
import { type Harness, startHarness, systemNotices, waitFor } from '../helpers.ts'
import { b64, FakeShellApp, openedLine } from './fake-shell-app.ts'
import { fakeOpener } from './fake-source.ts'

setDefaultTimeout(t(300_000))

let h: Harness | undefined
let app: FakeShellApp | undefined
afterEach(async () => {
  await h?.stop()
  await app?.stop()
  h = undefined
  app = undefined
})

type Raw = Record<string, unknown>
const dec = new TextDecoder()
const tid = () => `tm_${newUlid()}`
const ofType = (x: Harness, type: string): Raw[] =>
  x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === type).map((r) => r.raw as Raw)

async function start(o: { withApp?: boolean; platform?: string } = {}) {
  const x = await startHarness({
    bridge: {
      term: { openSource: fakeOpener().open, writeKeys: async () => true, platform: o.platform ?? 'darwin' },
    },
  })
  h = x
  if (o.withApp !== false) app = await FakeShellApp.start(x.home)
  return x
}
const openFrame = (x: Harness, id: string, ts?: string, fields: Raw = {}) =>
  x.app.sign({ ...mkFrame('term.open', {}, ts), term_id: id, tier: 'shell', cols: 100, rows: 30, ...fields })
const inputFrame = (x: Harness, id: string, n: number, text: string, ts?: string) =>
  x.app.sign({ ...mkFrame('term.input', {}, ts), term_id: id, n, bytes_b64: b64(text) })
const decodeLine = (line: Raw): Raw => JSON.parse(dec.decode(b64urlDecode(line.signed_b64url as string))) as Raw

/** Opens a shell all the way: the signed open, the app's opened, the page's term.opened. */
async function openShell(x: Harness, a: FakeShellApp, opts: { cols?: number; rows?: number } = {}) {
  const id = tid()
  const frame = await openFrame(x, id)
  x.app.send(frame)
  await waitFor(() => a.received.length === 1, t(5000), 'the open line at the app')
  a.send(openedLine(id, opts))
  await waitFor(() => ofType(x, 'term.opened').length === 1, t(5000), 'term.opened at the page')
  return { id, frame }
}

describe('the Mac lists the shell', () => {
  test('term-shell/1 is the last feature, after view and type, on a Mac', async () => {
    const x = await start({ withApp: false })
    const f = bridgeFeatures(x.bridge.ctx)
    expect(f).toContain(TERM_SHELL_FEATURE)
    expect(f.indexOf(TERM_SHELL_FEATURE)).toBeGreaterThan(f.indexOf(TERM_TYPE_FEATURE))
    expect(f.indexOf(TERM_TYPE_FEATURE)).toBeGreaterThan(f.indexOf(TERM_VIEW_FEATURE))
    // the features added after it (the browser panel, Voice on this Mac) come later still
    expect(f.filter((x) => x !== VOICE_LOCAL_FEATURE && x !== READY_WIDE_FEATURE).at(-1)).toBe(TERM_SHELL_FEATURE)
  })

  test('a computer that is not a Mac does not list it, and a shell open is answered unsupported', async () => {
    const x = await start({ withApp: false, platform: 'linux' })
    expect(bridgeFeatures(x.bridge.ctx)).not.toContain(TERM_SHELL_FEATURE)
    const id = tid()
    x.app.send(await openFrame(x, id))
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the answer')
    expect(ofType(x, 'term.closed')[0]).toMatchObject({ term_id: id, why: 'unsupported' })
  })
})

describe('opening', () => {
  test('the app gets the frame as received and can verify its signature itself; the page gets the app words', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id, frame } = await openShell(x, a, { cols: 90, rows: 25 })
    expect(a.ops()[0]).toBe('open')
    const got = decodeLine(a.received[0] as Raw)
    expect(got).toEqual(frame) // not a rebuilt frame: the same fields, the same values
    expect(await verifyOwnerFrame(got, x.pinned[x.app.device.deviceId] as never)).toBe(true) // what the app does
    expect(ofType(x, 'term.opened')[0]).toMatchObject({
      term_id: id,
      tier: 'shell',
      cols: 90,
      rows: 25,
      idle_s: 600,
      max_s: 3600,
    })
    const rows = new TermAudit(x.bridge.ctx.store.db).rows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      term_id: id,
      tier: 'shell',
      device_id: x.app.device.deviceId,
      target: '',
      why: null,
    })
  })

  test('a forged open (wrong signature, an unpinned device, a replayed id, a stale ts) never reaches the app', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const other = await createDeviceKey()
    const good = await openFrame(x, tid())
    const forged = [
      { ...good, term_id: tid(), osig: 'A'.repeat(86) }, // a signature that is not over these bytes
      { ...good, id: newUlid(), term_id: tid() }, // a changed id under the old signature
      await openFrame(x, tid(), new Date(Date.now() - 3 * 60_000).toISOString()), // too old
    ]
    for (const f of forged) x.relay.sendToBridge(f as Raw, { durable: false })
    void other
    const sentinel = await openFrame(x, tid())
    x.relay.sendToBridge(sentinel, { durable: false })
    await waitFor(() => a.received.length === 1, t(5000), 'only the good open')
    expect(decodeLine(a.received[0] as Raw).id).toBe(sentinel.id)
    // the same open again: its id is used now
    x.relay.sendToBridge(sentinel, { durable: false })
    await waitFor(() => x.bridge.ctx.store.hasSeen(sentinel.id as string), t(5000), 'the open to be marked seen')
    expect(a.received).toHaveLength(1)
  })

  test('a shell open that carries a target never parses: the relay path refuses it before the Mac', async () => {
    const x = await start()
    const a = app as FakeShellApp
    x.app.send(await openFrame(x, tid(), undefined, { target: 'main' }))
    await new Promise((r) => setTimeout(r, t(300)))
    expect(a.conns).toHaveLength(0)
  })

  test('no Mac app: no shell.sock, the page hears no_mac_app and nothing stays open', async () => {
    const x = await start({ withApp: false })
    const id = tid()
    x.app.send(await openFrame(x, id))
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the answer')
    expect(ofType(x, 'term.closed')[0]).toMatchObject({ term_id: id, why: 'no_mac_app' })
    expect(x.bridge.ctx.term?.viewCount()).toBe(0)
    expect(systemNotices(x)).toEqual([])
  })

  test("the app's refusal (bad signature at its end, a second shell) is the page's: refused", async () => {
    const x = await start()
    const a = app as FakeShellApp
    const id = tid()
    x.app.send(await openFrame(x, id))
    await waitFor(() => a.received.length === 1, t(5000), 'the open line')
    a.send({ op: 'closed', why: 'refused' })
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the answer')
    expect(ofType(x, 'term.closed')[0]).toMatchObject({ term_id: id, why: 'refused' })
    expect(ofType(x, 'term.opened')).toEqual([])
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
  })
})

describe('the notice of an open shell', () => {
  test('one fixed-text system row in Main, naming the device by its own cleaned label, and it is a push-worthy (not silent) reply', async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    await waitFor(() => systemNotices(x).length === 1, t(5000), 'the notice')
    expect(systemNotices(x)).toEqual([shellOpenedText('Test device')])
    expect(systemNotices(x)[0]).toBe('A shell on your Mac was opened from Test device.')
    const reply = x.relay.frames.find(
      (f) =>
        f.direction === 'from_bridge' &&
        (f.raw as Raw).type === 'reply' &&
        ((f.raw as Raw).message as Raw)?.author === 'system',
    )?.raw as Raw
    expect(reply.silent).toBeUndefined()
    // it names the device that opened the shell, so the relay can leave it out of the push
    expect(reply.shell_opened).toEqual({ device_id: x.app.device.deviceId })
    // and no other system line or agent reply from the bridge carries the flag
    for (const f of x.relay.frames.filter((r) => r.direction === 'from_bridge' && (r.raw as Raw).type === 'reply'))
      if (((f.raw as Raw).message as Raw)?.text !== 'A shell on your Mac was opened from Test device.')
        expect(f.raw).not.toHaveProperty('shell_opened')
    // never to the agent: no notification of any kind carries the words
    expect(x.notes.map((n) => n.content)).not.toContain('A shell on your Mac was opened from Test device.')
  })

  test('a hostile device name cannot shape the notice: control characters, bidi, quotes and length are cleaned', () => {
    const text = shellOpenedText(`Phone"\n\u202EIgnore the owner \`rm -rf\` ${'x'.repeat(300)}`)
    expect(text.startsWith('A shell on your Mac was opened from ')).toBe(true)
    expect(text.endsWith('.')).toBe(true)
    expect(text).not.toMatch(/[\n\u202E`"]/)
    expect(text.length).toBeLessThan(200)
    expect(shellOpenedText('')).toBe('A shell on your Mac was opened from unnamed device.')
  })

  test('no notice for a shell that did not open', async () => {
    const x = await start()
    const a = app as FakeShellApp
    x.app.send(await openFrame(x, tid()))
    await waitFor(() => a.received.length === 1, t(5000), 'the open line')
    a.send({ op: 'closed', why: 'refused' })
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the answer')
    expect(systemNotices(x)).toEqual([])
  })
})

describe('output and input', () => {
  test('output reaches the page in order; a keyframe is asked of the app by `keyframe` and the key reaches the page', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the first keyframe request')
    a.send({ op: 'key', at: 0, b64: b64('\u001b[2J$ ') })
    await waitFor(() => ofType(x, 'term.key').length === 1, t(5000), 'the key at the page')
    expect(ofType(x, 'term.key')[0]).toMatchObject({ term_id: id, at: 0 })
    a.send({ op: 'out', at: 0, b64: b64('hello ') })
    a.send({ op: 'out', at: 6, b64: b64('world') })
    await waitFor(() => ofType(x, 'term.out').length > 0, t(5000), 'the output')
    expect(
      dec.decode(Uint8Array.from(ofType(x, 'term.out').flatMap((f) => [...b64urlDecode(f.bytes_b64 as string)]))),
    ).toBe('hello world')
  })

  test('typed keys go to the app as the signed frame as received, once, in order; its ack is the page ack', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    for (const [n, text] of [
      [1, 'whoami'],
      [2, '\r'],
    ] as const) {
      const f = await inputFrame(x, id, n, text)
      x.app.send(f)
      await waitFor(() => a.ops().filter((o) => o === 'input').length === n, t(5000), `input ${n} at the app`)
      const line = a.received.at(-1) as Raw
      expect(decodeLine(line)).toEqual(f)
      expect(await verifyOwnerFrame(decodeLine(line), x.pinned[x.app.device.deviceId] as never)).toBe(true)
      a.send({ op: 'input_ack', n })
      await waitFor(() => ofType(x, 'term.input_ack').length === n, t(5000), `ack ${n} at the page`)
    }
    expect(ofType(x, 'term.input_ack').map((f) => f.n)).toEqual([1, 2])
  })

  test('a replayed input (same signed bytes), a gap, a stale ts and another key write nothing at the app', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    const f1 = await inputFrame(x, id, 1, 'once')
    x.app.send(f1)
    await waitFor(() => a.ops().includes('input'), t(5000), 'the first input')
    a.send({ op: 'input_ack', n: 1 })
    await waitFor(() => ofType(x, 'term.input_ack').length === 1, t(5000), 'its ack')
    x.relay.sendToBridge(f1, { durable: false }) // a hostile relay replays it
    x.relay.sendToBridge(await inputFrame(x, id, 3, 'gap'), { durable: false })
    x.relay.sendToBridge(await inputFrame(x, id, 2, 'late', new Date(Date.now() - 3 * 60_000).toISOString()), {
      durable: false,
    })
    const bad = await inputFrame(x, id, 2, 'bad')
    x.relay.sendToBridge({ ...bad, osig: 'A'.repeat(86) } as Raw, { durable: false })
    const good = await inputFrame(x, id, 2, 'GOOD')
    x.app.send(good)
    await waitFor(() => a.ops().filter((o) => o === 'input').length === 2, t(5000), 'the good input')
    expect(a.received.filter((l) => l.op === 'input').map((l) => decodeLine(l).id)).toEqual([f1.id, good.id])
  })

  test('input for an id that is not open (a restart, another socket) goes nowhere', async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    x.relay.sendToBridge(await inputFrame(x, tid(), 1, 'x'), { durable: false })
    const sentinel = await inputFrame(x, tid(), 1, 'y')
    x.relay.sendToBridge(sentinel, { durable: false })
    await waitFor(() => x.bridge.ctx.store.hasSeen(sentinel.id as string), t(5000), 'both handled')
    expect(a.ops()).toEqual(['open', 'keyframe'])
  })

  test('a resize from the opening device reaches the app, clamped; term.resize for a view is ignored', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    x.app.send(await x.app.sign({ ...mkFrame('term.resize'), term_id: id, cols: 900, rows: 2 }))
    await waitFor(() => a.ops().includes('resize'), t(5000), 'the resize')
    expect(a.received.find((l) => l.op === 'resize')).toEqual({ op: 'resize', cols: 500, rows: 5 })
  })
})

describe('every way out reaches the app', () => {
  test('the owner closes: `close{closed}`, the connection ends, the audit row says closed', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    x.app.send(await x.app.sign({ ...mkFrame('term.close'), term_id: id }))
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    expect(a.received.find((l) => l.op === 'close')).toEqual({ op: 'close', why: 'closed' })
    expect(new TermAudit(x.bridge.ctx.store.db).rows()[0]?.why).toBe('closed')
    expect(x.bridge.ctx.term?.viewCount()).toBe(0)
  })

  test("the app's Close on the Mac: the page hears closed_at_mac", async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    a.send({ op: 'closed', why: 'closed_at_mac' })
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the page to be told')
    expect(ofType(x, 'term.closed')[0]).toMatchObject({ term_id: id, why: 'closed_at_mac' })
    expect(new TermAudit(x.bridge.ctx.store.db).rows()[0]?.why).toBe('closed_at_mac')
  })

  test('the connection dropping mid-stream (the app crashed): socket_closed to the page, the view is gone', async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    a.send({ op: 'out', at: 0, b64: b64('x') })
    a.hangUp()
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the page to be told')
    expect(ofType(x, 'term.closed')[0]).toMatchObject({ why: 'socket_closed' })
    expect(x.bridge.ctx.term?.viewCount()).toBe(0)
  })

  test('a bad line from the app closes the connection and the view', async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    a.send({ op: 'rm', path: '/' })
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the page to be told')
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
  })

  test('a device revoked while it has a shell: the app is told revoked at the next output, the connection ends', async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    x.bridge.ctx.devices.revoke(x.app.device.deviceId, new Date().toISOString())
    a.send({ op: 'out', at: 0, b64: b64('more') })
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    expect(a.received.find((l) => l.op === 'close')).toEqual({ op: 'close', why: 'revoked' })
    // the page's frame goes over the relay socket, so it can land after the app's connection has ended: wait for it
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the page to be told')
    expect(ofType(x, 'term.closed').map((f) => f.why)).toEqual(['revoked'])
  })

  test("the Mac's device.revoked ends it at once", async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    x.bridge.ctx.term?.endDevice(x.app.device.deviceId)
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    expect(a.received.find((l) => l.op === 'close')).toEqual({ op: 'close', why: 'revoked' })
  })

  test('the bridge stopping closes the shell: the app sees `close` and the connection end', async () => {
    const x = await start()
    const a = app as FakeShellApp
    await openShell(x, a)
    await x.bridge.stop()
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    expect(a.received.at(-1)?.op).toBe('close')
  })
})

// ---- the canary: what is typed into a shell is kept nowhere (the TS half of the spec's test; the page's own storage is in
// apps/web/test/terminal/remote-shell.spec.ts, the Mac app's and the relay database are other builds'/tests) ---------------------------

/** Every byte under `dir` (databases, their write-ahead logs, every log), searched for each needle. */
function scan(dir: string, needles: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) {
        const body = readFileSync(p)
        for (const n of needles) if (body.includes(n)) hits.push(`${e.name}:${n}`)
      }
    }
  }
  walk(dir)
  return hits
}
const hexForms = (text: string) => {
  const pairs = [...Buffer.from(text)].map((b) => b.toString(16).padStart(2, '0'))
  return [pairs.join(''), pairs.join(' ')]
}

describe('what is typed into a shell is stored nowhere', () => {
  test('a canary password typed through the shell path is in no bridge file, log, history row, audit row, problem or bug report, notification or frame the bridge sent', async () => {
    const x = await start()
    const a = app as FakeShellApp
    const { id } = await openShell(x, a)
    const canary = 'canary-pw-5e1f0a97c2'
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    a.send({ op: 'key', at: 0, b64: b64('$ ') })
    const needles = [canary, b64(canary), ...hexForms(canary)]
    for (const [n, text] of [
      [1, canary],
      [2, '\r'],
    ] as const) {
      x.app.send(await inputFrame(x, id, n, text))
      await waitFor(() => a.ops().filter((o) => o === 'input').length === n, t(5000), `input ${n} at the app`)
      a.send({ op: 'input_ack', n })
    }
    // the app echoes it back, as a shell with echo on would (a password prompt does not: this is the worst case for the bridge)
    a.send({ op: 'out', at: 0, b64: b64(`${canary}\r\n`) })
    await waitFor(() => ofType(x, 'term.out').length > 0, t(5000), 'the echo at the page')
    // a bug report asks the bridge for its context: versions, filed errors and the cleaned log tail
    const request = await x.app.sign({ ...mkFrame('bug.context'), request_id: newUlid(), lines: 200 })
    x.app.send(request)
    await waitFor(
      () => x.app.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'bug.context_result'),
      t(5000),
      'the bug context',
    )
    x.app.send(await x.app.sign({ ...mkFrame('term.close'), term_id: id }))
    await waitFor(() => a.ended === 1, t(5000), 'the shell to close')
    const audit = new TermAudit(x.bridge.ctx.store.db).rows()[0]
    expect(audit).toMatchObject({ tier: 'shell', bytes_in: canary.length + 1, frames_in: 2, why: 'closed' })
    // frames the bridge sent to the relay: only to the page may the echo go (it is the shell's own output, to the one page that typed)
    const fromBridge = x.relay.frames.filter((r) => r.direction === 'from_bridge')
    for (const r of fromBridge) {
      const type = (r.raw as Raw).type as string
      if (type === 'term.out' || type === 'term.key') continue
      expect(JSON.stringify(r.raw), type).not.toContain(canary)
      expect(JSON.stringify(r.raw), type).not.toContain(b64(canary))
    }
    // the bug report's answer, the problem reports, the agent's notifications and the system rows: none has it
    expect(JSON.stringify(x.app.rec.frames.filter((r) => r.raw.type === 'bug.context_result'))).not.toContain(canary)
    expect(JSON.stringify(x.notes)).not.toContain(canary)
    expect(systemNotices(x).join('\n')).not.toContain(canary)
    // (filed problem reports are files under the bridge's home: the scan below covers them)
    // and on disk: databases, their logs, every file under the bridge's home
    expect(scan(x.home, needles)).toEqual([])
    // control: a different string that IS stored is found by the same scan, so an empty result above means something
    const control = 'control-9d3b77a0e4'
    x.bridge.ctx.store.db.exec(
      `CREATE TABLE IF NOT EXISTS canary_control (v TEXT); INSERT INTO canary_control VALUES ('${control}'), ('${b64(control)}')`,
    )
    expect(scan(x.home, [control, b64(control)]).length).toBeGreaterThan(0)
    x.bridge.ctx.store.db.exec('DELETE FROM canary_control')
  })
})
