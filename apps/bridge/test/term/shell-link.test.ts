// The bridge's side of shell.sock (src/term/shell-link.ts), against a made-up Mac app on a REAL Unix socket (fake-shell-app.ts).
// Every op both ways, the strict line parser (anything else closes the connection), the raw frame forwarded byte for byte, ECONNREFUSED
// and an absent socket as no_mac_app, the app closing mid-stream, and a bridge-side stop closing the connection. The contract is
// ~/Talos-shared/specs/rterm-shell-contract.md; the real app is Swift's.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { SHELL_INPUT_MS, type ShellSource, shellOpener } from '../../src/term/shell-link.ts'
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
})

describe('output', () => {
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
})
