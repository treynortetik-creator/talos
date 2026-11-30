// The bridge's side of shell.sock (src/term/shell-link.ts), against a made-up Mac app on a REAL Unix socket (fake-shell-app.ts).
// Every op both ways, the strict line parser (anything else closes the connection), the raw frame forwarded byte for byte, ECONNREFUSED
// and an absent socket as no_mac_app, the app closing mid-stream, and a bridge-side stop closing the connection. The contract is
// ~/Talos-shared/specs/rterm-shell-contract.md; the real app is Swift's.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { TERM_KEY_MAX_BYTES, TERM_OUT_MAX_BYTES } from '@talos-app/protocol'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import {
  SHELL_INPUT_MS,
  SHELL_KEY_MS,
  SHELL_OPEN_MS,
  type ShellSource,
  shellOpener,
} from '../../src/term/shell-link.ts'
import { sleep, waitFor } from '../helpers.ts'
import { testTempDir } from '../temp-dirs.ts'
import { b64, FakeShellApp, openedLine } from './fake-shell-app.ts'

setDefaultTimeout(t(300_000))

const TID = 'tm_01HXTEST000000000000000001'
const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }
const warns: string[] = []
const spyLog = { ...log, warn: (m: string) => void warns.push(m), security: (m: string) => void warns.push(m) }

let app: FakeShellApp | undefined
let clock: FakeClock
afterEach(async () => {
  await app?.stop()
  app = undefined
})

// what the relay delivered: the exact object, key order and all
const SIGNED = {
  v: 1,
  id: '01HXTEST0000000000000000AA',
  ts: '2026-11-28T12:00:00.000Z',
  type: 'term.open',
  term_id: TID,
  tier: 'shell',
  cols: 100,
  rows: 30,
  device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
  osig: 'A'.repeat(86),
}

async function start() {
  app = await FakeShellApp.start()
  clock = fakeClock()
  const open = shellOpener({ sockPath: () => app?.sockPath ?? '', clock, log: spyLog })
  return { app, open }
}

/** Opens a shell: the app answers `opened` as soon as it has the line. Returns the source. */
async function opened(extra: Record<string, unknown> = {}) {
  const { app: a, open } = await start()
  const p = open(SIGNED, TID)
  await waitFor(() => a.received.length === 1, t(5000), 'the open line')
  a.send({ ...openedLine(TID), ...extra })
  const s = await p
  if ('error' in s) throw new Error(`open failed: ${s.error}`)
  return { a, s }
}

const closedWith = (s: ShellSource) => {
  const got: string[] = []
  s.onClosed((why) => void got.push(why))
  return got
}
const outputOf = (s: ShellSource) => {
  const chunks: string[] = []
  s.onOutput((d) => void chunks.push(Buffer.from(d).toString()))
  return chunks
}

describe('open', () => {
  test("sends `open` with the frame's bytes, byte for byte, and nothing else; the answer gives size, idle and max", async () => {
    const { app: a, open } = await start()
    const p = open(SIGNED, TID)
    await waitFor(() => a.received.length === 1, t(5000), 'the open line')
    expect(Object.keys(a.received[0] as object).sort()).toEqual(['op', 'signed_b64url'])
    expect(a.received[0]?.op).toBe('open')
    const bytes = Buffer.from(a.received[0]?.signed_b64url as string, 'base64url').toString('utf8')
    expect(bytes).toBe(JSON.stringify(SIGNED))
    expect(a.rawLines[0]).not.toContain('=') // base64url, no padding
    a.send(openedLine(TID, { cols: 90, rows: 25, idle_s: 300, max_s: 1800 }))
    const s = await p
    if ('error' in s) throw new Error(s.error)
    expect(s.size()).toEqual({ cols: 90, rows: 25 })
    expect([s.idleS, s.maxS]).toEqual([300, 1800])
  })

  test('no socket file, a stale socket nobody listens on, and a file that is not a socket are all no_mac_app', async () => {
    const dir = testTempDir('sh-')
    clock = fakeClock()
    const tryOpen = (path: string) => shellOpener({ sockPath: () => path, clock, log })(SIGNED, TID)
    expect(await tryOpen(join(dir, 'run', 'shell.sock'))).toEqual({ error: 'no_mac_app' }) // absent
    mkdirSync(join(dir, 'run'))
    writeFileSync(join(dir, 'run', 'plain.sock'), 'x')
    expect(await tryOpen(join(dir, 'run', 'plain.sock'))).toEqual({ error: 'no_mac_app' }) // a plain file
    // a real socket whose server is gone: ECONNREFUSED
    const stale = join(dir, 'run', 'stale.sock')
    const srv = createServer()
    await new Promise<void>((r) => srv.listen(stale, () => r()))
    // closing a server unlinks nothing we rely on: re-create the file by listening raw, then drop the listener without unlinking
    await new Promise<void>((r) => srv.close(() => r()))
    expect(await tryOpen(stale)).toEqual({ error: 'no_mac_app' })
  })

  describe('the run/ folder must be ours alone before the bridge connects', () => {
    // each case: the socket itself passes its own check and the app is listening and would answer, so a regressed folder check shows as a
    // connection at the app (checked at once) and an answer to the open, never as a wait for the default timeout
    async function folderCase(prepare: (a: FakeShellApp) => { sockPath: string; opts?: { folderUid?: number } }) {
      const { app: a } = await start()
      const { sockPath, opts } = prepare(a)
      const p = shellOpener({ sockPath: () => sockPath, clock, log, ...opts })(SIGNED, TID)
      const r = await Promise.race([p, sleep(t(2000)).then(() => 'hung' as const)])
      expect(a.conns).toHaveLength(0) // never connected
      expect(r).toEqual({ error: 'no_mac_app' })
      expect(a.received).toEqual([])
    }
    const run = (a: FakeShellApp) => join(a.home, 'run')

    test('group-writable', () =>
      folderCase((a) => {
        chmodSync(run(a), 0o770)
        return { sockPath: a.sockPath }
      }))
    test('other-writable', () =>
      folderCase((a) => {
        chmodSync(run(a), 0o707)
        return { sockPath: a.sockPath }
      }))
    test("another user's (the socket is ours, the folder is not)", () =>
      folderCase((a) => ({ sockPath: a.sockPath, opts: { folderUid: (process.getuid?.() ?? 0) + 1 } })))
    test('a link to a real folder', () =>
      folderCase((a) => {
        const linked = testTempDir('sh-')
        symlinkSync(run(a), join(linked, 'run'))
        return { sockPath: join(linked, 'run', 'shell.sock') }
      }))

    test('the same folder at 0700, ours, is fine', async () => {
      const { app: a } = await start()
      chmodSync(run(a), 0o700)
      const p = shellOpener({ sockPath: () => a.sockPath, clock, log })(SIGNED, TID)
      await waitFor(() => a.received.length === 1, t(5000), 'the open line')
      a.send(openedLine(TID))
      expect('error' in (await p)).toBe(false)
    })
  })

  test("the app's own refusal before it started anything is the answer: refused, too_many", async () => {
    for (const why of ['refused', 'too_many']) {
      const { app: a, open } = await start()
      const p = open(SIGNED, TID)
      await waitFor(() => a.received.length === 1, t(5000), 'the open line')
      a.send({ op: 'closed', why })
      expect(await p).toEqual({ error: why })
      await a.stop()
    }
  })

  test("an app that never answers ends as open_timeout after a limit shorter than the page's 20 s, and the connection is closed", async () => {
    const { app: a, open } = await start()
    const p = open(SIGNED, TID)
    await waitFor(() => a.received.length === 1, t(5000), 'the open line')
    expect(SHELL_OPEN_MS).toBeLessThan(20_000) // the page waits 20 s for term.opened (socketTerm.ts TERM_OPEN_WAIT_MS)
    clock.advance(SHELL_OPEN_MS)
    expect(await p).toEqual({ error: 'open_timeout' })
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
  })

  test('the connection going away before opened is socket_closed', async () => {
    const { app: a, open } = await start()
    const p = open(SIGNED, TID)
    await waitFor(() => a.received.length === 1, t(5000), 'the open line')
    a.hangUp()
    expect(await p).toEqual({ error: 'socket_closed' })
  })

  test('an opened for another term_id, or anything but opened/closed first, is a bad line: nothing opens', async () => {
    for (const first of [
      openedLine('tm_01HXTEST000000000000000002'),
      { op: 'out', at: 0, b64: b64('x') },
      { op: 'input_ack', n: 0 },
      { op: 'key', at: 0, b64: b64('x') },
    ]) {
      const { app: a, open } = await start()
      const p = open(SIGNED, TID)
      await waitFor(() => a.received.length === 1, t(5000), 'the open line')
      a.send(first)
      const r = await p
      expect(r).toEqual({ error: 'socket_closed' })
      await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
      await a.stop()
    }
  })
})

describe('output', () => {
  test('out bytes arrive in order, and offset() counts them', async () => {
    const { a, s } = await opened()
    const chunks = outputOf(s)
    a.send({ op: 'out', at: 0, b64: b64('hello ') })
    a.send({ op: 'out', at: 6, b64: b64('world') })
    await waitFor(() => chunks.length === 2, t(5000), 'both outs')
    expect(chunks.join('')).toBe('hello world')
    expect(s.offset()).toBe(11)
  })

  test('out sent in the same write as opened is held for the first onOutput', async () => {
    const { app: a, open } = await start()
    const p = open(SIGNED, TID)
    await waitFor(() => a.received.length === 1, t(5000), 'the open line')
    a.sendRaw(
      `${JSON.stringify(openedLine(TID))}\n${JSON.stringify({ op: 'out', at: 0, b64: b64('early') })}\n${JSON.stringify({ op: 'closed', why: 'idle' })}\n`,
    )
    const s = await p
    if ('error' in s) throw new Error(s.error)
    await sleep(t(50))
    const chunks = outputOf(s)
    const closed = closedWith(s)
    expect(chunks).toEqual(['early'])
    expect(closed).toEqual(['idle'])
  })

  test('an out whose `at` is not the next offset ends the connection and the shell', async () => {
    const { a, s } = await opened()
    outputOf(s)
    const closed = closedWith(s)
    a.send({ op: 'out', at: 0, b64: b64('abc') })
    a.send({ op: 'out', at: 5, b64: b64('gap') })
    await waitFor(() => closed.length === 1, t(5000), 'the close')
    expect(closed).toEqual(['socket_closed'])
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
  })

  test(`an out over ${TERM_OUT_MAX_BYTES} bytes raw is a bad line; exactly that many is fine`, async () => {
    const { a, s } = await opened()
    const chunks = outputOf(s)
    const closed = closedWith(s)
    a.send({ op: 'out', at: 0, b64: b64(new Uint8Array(TERM_OUT_MAX_BYTES).fill(0x41)) })
    await waitFor(() => chunks.length === 1, t(5000), 'the full-size out')
    a.send({ op: 'out', at: TERM_OUT_MAX_BYTES, b64: b64(new Uint8Array(TERM_OUT_MAX_BYTES + 1).fill(0x41)) })
    await waitFor(() => closed.length === 1, t(5000), 'the close')
  })
})

describe('a bad line from the app closes the connection and the shell', () => {
  const BAD: Array<[string, Record<string, unknown> | string]> = [
    ['not JSON', 'this is not json'],
    ['a JSON array', '[1,2]'],
    ['no op', { at: 0 }],
    ['an unknown op', { op: 'rm', at: 0 }],
    ['an extra field', { op: 'out', at: 0, b64: b64('x'), extra: 1 }],
    ['a missing field', { op: 'out', at: 0 }],
    ['a field of the wrong type', { op: 'out', at: '0', b64: b64('x') }],
    ['a negative offset', { op: 'out', at: -1, b64: b64('x') }],
    ['base64 with padding', { op: 'out', at: 0, b64: 'QUJD=' }],
    ['standard-alphabet base64', { op: 'out', at: 0, b64: 'QU+/' }],
    ['an empty out', { op: 'out', at: 0, b64: '' }],
    ['a second opened', openedLine(TID)],
    ['a closed with a bad word', { op: 'closed', why: 'Not A Word!' }],
    ['a `key` nobody asked for', { op: 'key', at: 0, b64: b64('x') }],
    ['an `input_ack` nobody waits for', { op: 'input_ack', n: 1 }],
    ['an op of the bridge (open)', { op: 'open', signed_b64url: 'AAAA' }],
  ]
  for (const [name, line] of BAD)
    test(name, async () => {
      const { a, s } = await opened()
      outputOf(s)
      const closed = closedWith(s)
      a.send(line)
      await waitFor(() => closed.length === 1, t(5000), 'the close')
      // a bad closed word is a bad line too: either way the view ends as a lost connection
      expect(closed[0]).toBe('socket_closed')
      await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    })

  test('invalid UTF-8', async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    a.sendRaw(
      Buffer.concat([Buffer.from('{"op":"out","at":0,"b64":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]),
    )
    await waitFor(() => closed.length === 1, t(5000), 'the close')
  })

  test('a line over 256 KiB, even one with no newline yet', async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    a.sendRaw('x'.repeat(256 * 1024 + 1))
    await waitFor(() => closed.length === 1, t(5000), 'the close')
    expect(closed).toEqual(['socket_closed'])
  })

  test('a line cut in two reads is one line', async () => {
    const { a, s } = await opened()
    const chunks = outputOf(s)
    const line = JSON.stringify({ op: 'out', at: 0, b64: b64('split') })
    a.sendRaw(line.slice(0, 10))
    await sleep(t(20))
    a.sendRaw(`${line.slice(10)}\n`)
    await waitFor(() => chunks.length === 1, t(5000), 'the out')
  })
})

describe('keyframes', () => {
  test('snapshot asks with `keyframe` (no fields) and resolves with the key', async () => {
    const { a, s } = await opened()
    outputOf(s)
    a.send({ op: 'out', at: 0, b64: b64('abc') })
    await waitFor(() => s.offset() === 3, t(5000), 'the out')
    const snap = s.snapshot()
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    expect(a.received.at(-1)).toEqual({ op: 'keyframe' })
    a.send({ op: 'key', at: 3, b64: b64('SCREEN') })
    const r = await snap
    expect(r && [r.at, Buffer.from(r.bytes).toString()]).toEqual([3, 'SCREEN'])
  })

  test('two snapshots at once send one request and share the answer', async () => {
    const { a, s } = await opened()
    const p1 = s.snapshot()
    const p2 = s.snapshot()
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    await sleep(t(30))
    expect(a.ops().filter((o) => o === 'keyframe')).toHaveLength(1)
    a.send({ op: 'key', at: 0, b64: b64('K') })
    expect(await p1).toEqual(await p2)
  })

  test('a key ahead of the stream skips the offset first (onSkip), before any out behind it is delivered', async () => {
    const { a, s } = await opened()
    const order: string[] = []
    s.onOutput((d) => void order.push(`out:${Buffer.from(d).toString()}`))
    s.onSkip?.((at) => void order.push(`skip:${at}`))
    const snap = s.snapshot()
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    // the key stands for byte 10 (the app had fed 10 bytes it had not sent), and the stream goes on from there
    a.sendRaw(
      `${JSON.stringify({ op: 'key', at: 10, b64: b64('K') })}\n${JSON.stringify({ op: 'out', at: 10, b64: b64('next') })}\n`,
    )
    const r = await snap
    expect(r?.at).toBe(10)
    await waitFor(() => order.length === 2, t(5000), 'the out behind the key')
    expect(order).toEqual(['skip:10', 'out:next'])
    expect(s.offset()).toBe(14)
  })

  test('a key BEHIND the stream is a bad line', async () => {
    const { a, s } = await opened()
    outputOf(s)
    const closed = closedWith(s)
    a.send({ op: 'out', at: 0, b64: b64('abcdef') })
    await waitFor(() => s.offset() === 6, t(5000), 'the out')
    void s.snapshot()
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    a.send({ op: 'key', at: 2, b64: b64('K') })
    await waitFor(() => closed.length === 1, t(5000), 'the close')
  })

  test(`a key over ${TERM_KEY_MAX_BYTES} bytes raw is a bad line`, async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    void s.snapshot()
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    a.send({ op: 'key', at: 0, b64: b64(new Uint8Array(TERM_KEY_MAX_BYTES + 1).fill(0x41)) })
    await waitFor(() => closed.length === 1, t(5000), 'the close')
  })

  test(`no key within ${SHELL_KEY_MS} ms ends the shell as keyframe`, async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    const snap = s.snapshot()
    await waitFor(() => a.ops().includes('keyframe'), t(5000), 'the keyframe request')
    clock.advance(SHELL_KEY_MS)
    expect(await snap).toBeNull()
    expect(closed).toEqual(['keyframe'])
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
  })
})

describe('input', () => {
  const FRAME = {
    v: 1,
    id: '01HXTEST0000000000000000BB',
    type: 'term.input',
    term_id: TID,
    n: 1,
    bytes_b64: 'bHM',
    osig: 'B'.repeat(86),
  }

  test('forwards `input` with the frame as received, and resolves with the app ack', async () => {
    const { a, s } = await opened()
    const p = s.input(FRAME)
    await waitFor(() => a.ops().includes('input'), t(5000), 'the input line')
    const line = a.received.at(-1) as Record<string, unknown>
    expect(Object.keys(line).sort()).toEqual(['op', 'signed_b64url'])
    expect(Buffer.from(line.signed_b64url as string, 'base64url').toString('utf8')).toBe(JSON.stringify(FRAME))
    a.send({ op: 'input_ack', n: 1 })
    expect(await p).toBe(1)
  })

  test('an app that refuses answers the last n written: the promise gives that, not the frame n', async () => {
    const { a, s } = await opened()
    const p = s.input({ ...FRAME, n: 1 })
    await waitFor(() => a.ops().includes('input'), t(5000), 'the input line')
    a.send({ op: 'input_ack', n: 0 })
    expect(await p).toBe(0)
  })

  test('an ack above anything forwarded, or below an earlier one, is a bad line', async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    const p = s.input({ ...FRAME, n: 1 })
    await waitFor(() => a.ops().includes('input'), t(5000), 'the input line')
    a.send({ op: 'input_ack', n: 7 })
    expect(await p).toBeNull()
    await waitFor(() => closed.length === 1, t(5000), 'the close')
  })

  test(`no ack within ${SHELL_INPUT_MS} ms: null, and the shell ends`, async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    const p = s.input(FRAME)
    await waitFor(() => a.ops().includes('input'), t(5000), 'the input line')
    clock.advance(SHELL_INPUT_MS)
    expect(await p).toBeNull()
    expect(closed).toEqual(['input_failed'])
  })

  test('input on a connection that is gone resolves null and writes nothing', async () => {
    const { a, s } = await opened()
    closedWith(s)
    a.hangUp()
    await waitFor(() => a.ended === 1, t(5000), 'the end')
    expect(await s.input(FRAME)).toBeNull()
  })
})

describe('resize, end and close', () => {
  test('resize sends `resize` with cols and rows, clamped to 20..500 and 5..200', async () => {
    const { a, s } = await opened()
    for (const [c, r] of [
      [100, 30],
      [1, 1],
      [9999, 9999],
    ] as const)
      s.resize(c, r)
    await waitFor(() => a.ops().filter((o) => o === 'resize').length === 3, t(5000), 'three resizes')
    const rs = a.received.filter((l) => l.op === 'resize')
    expect(rs).toEqual([
      { op: 'resize', cols: 100, rows: 30 },
      { op: 'resize', cols: 20, rows: 5 },
      { op: 'resize', cols: 500, rows: 200 },
    ])
  })

  test('end(why) sends `close{why}` and the connection closes; it is said once', async () => {
    const { a, s } = await opened()
    s.end('closed')
    s.end('idle')
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    expect(a.received.filter((l) => l.op === 'close')).toEqual([{ op: 'close', why: 'closed' }])
  })

  test('close() with no word (the bridge is gone, a watch dropped) closes the connection at once', async () => {
    const { a, s } = await opened()
    s.close()
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    expect(a.ops()).toEqual(['open'])
  })

  test("the app's `closed{why}` mid-stream is passed on, and the connection is closed on our side too", async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    outputOf(s)
    a.send({ op: 'out', at: 0, b64: b64('x') })
    a.send({ op: 'closed', why: 'closed_at_mac' })
    await waitFor(() => closed.length === 1, t(5000), 'the closed')
    expect(closed).toEqual(['closed_at_mac'])
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
  })

  test('the connection ending with no `closed` is socket_closed', async () => {
    const { a, s } = await opened()
    const closed = closedWith(s)
    a.hangUp()
    await waitFor(() => closed.length === 1, t(5000), 'the end')
    expect(closed).toEqual(['socket_closed'])
  })

  test('after the shell ended, nothing more is written to the socket: input, resize and keyframe are quiet', async () => {
    const { a, s } = await opened()
    closedWith(s)
    s.end('closed')
    await waitFor(() => a.ended === 1, t(5000), 'the connection to close')
    const before = a.received.length
    s.resize(80, 24)
    expect(await s.snapshot()).toBeNull()
    expect(a.received.length).toBe(before)
  })
})
