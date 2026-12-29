import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { SHELL_INPUT_MS, type ShellSource, shellOpener } from '../../src/term/shell-link.ts'
import { waitFor } from '../helpers.ts'
import { testTempDir } from '../temp-dirs.ts'
import { b64, FakeShellApp, openedLine } from './fake-shell-app.ts'

setDefaultTimeout(t(300_000))

const TID = 'tm_01HXTEST000000000000000001'
const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }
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
  const open = shellOpener({ sockPath: () => app?.sockPath ?? '', clock, log })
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
      const r = await p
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
    test("another user's (the socket is ours, the folder is not)", () =>
      folderCase((a) => ({ sockPath: a.sockPath, opts: { folderUid: (process.getuid?.() ?? 0) + 1 } })))
    test('a link to a real folder', () =>
      folderCase((a) => {
        const linked = testTempDir('sh-')
        symlinkSync(run(a), join(linked, 'run'))
        return { sockPath: join(linked, 'run', 'shell.sock') }
      }))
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
