// ci-requires: tmux
// (CI deals this file only to a machine that has tmux 3.2+: docs/CI-MACHINES.md, "Tools a test file needs".)
// The terminal view against a REAL tmux on a private socket (talos-test-<pid>-<n>, never the owner's `talos`): the control-mode
// reader, the keyframe with its history, the order of live output, the skip ahead after an overrun, a pane that changes size
// or ends, and the control client stopping with the last viewer. The pane prints what the test writes into a fifo, so a test
// says exactly what the pane shows. The clock is a fake one (the 16 ms coalescing, the idle times); waits are for data to arrive.

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Frame } from '@talos-app/protocol'
import { fakeClock, t, testTmuxSocket, waitFor } from '@talos-app/testkit'
import {
  parseClientActivity,
  REMOTE_TYPED_OPTION,
  TmuxCommands,
  versionIsSupported,
} from '../../src/supervisor/tmux-commands.ts'
import { TermAudit } from '../../src/term/audit.ts'
import { tmuxSourceOpener } from '../../src/term/control.ts'
import { TermService } from '../../src/term/service.ts'
import { tmuxKeys } from '../../src/term/wiring.ts'

setDefaultTimeout(t(300_000)) // the waits below scale with the machine; so does the limit on the whole test

const CONF = resolve(import.meta.dir, '../../../desktop/Resources/tmux.conf')
const TMUX = spawnSync('sh', ['-c', 'command -v tmux']).stdout?.toString().trim() ?? ''
const haveTmux = TMUX !== '' && versionIsSupported(spawnSync(TMUX, ['-V']).stdout?.toString() ?? '')
const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'

// The servers live where the supervisor's own do (its environment has no TMUX_TMPDIR), so the source finds them the same way.
const tmuxEnv = (): Record<string, string> => {
  const e: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !['TMUX', 'TMUX_PANE', 'TMUX_TMPDIR'].includes(k)) e[k] = v
  return e
}

let n = 0
const sockets: string[] = []
const dirs: string[] = []
const fds: number[] = []
const stops: Array<() => void> = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
  for (const fd of fds.splice(0)) closeSync(fd)
  for (const s of sockets.splice(0)) {
    spawnSync(TMUX, ['-L', s, 'kill-server'], { env: tmuxEnv() })
    rmSync(join('/tmp', `tmux-${process.getuid?.()}`, s), { force: true })
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * A tmux server of its own whose pane has the terminal in RAW mode with no echo and copies every byte it receives to a file: what
 * the test types is what the file holds, byte for byte, and nothing else is in it.
 */
function rawPane() {
  const socket = testTmuxSocket(`${process.pid}-${n++}`)
  sockets.push(socket)
  const dir = mkdtempSync(join(tmpdir(), 'talos-term-'))
  dirs.push(dir)
  const out = join(dir, 'typed')
  const r = spawnSync(
    TMUX,
    [
      '-L',
      socket,
      '-f',
      CONF,
      'new-session',
      '-d',
      '-s',
      'agent',
      '-x',
      '80',
      '-y',
      '10',
      `stty raw -echo; exec cat > ${out}`,
    ],
    { env: tmuxEnv() },
  )
  if (r.status !== 0) throw new Error(`tmux new-session failed: ${r.stderr}`)
  const tm = (...args: string[]) => spawnSync(TMUX, ['-L', socket, '-f', CONF, ...args], { env: tmuxEnv() })
  const typed = (): Buffer => {
    try {
      return readFileSync(out)
    } catch {
      return Buffer.alloc(0)
    }
  }
  return { socket, tm, typed, out }
}

const opener = (socket: string) => tmuxSourceOpener({ tmux: TMUX, configPath: CONF, socket, env: tmuxEnv() })

// skip: tmux 3.2 or newer is not installed on this machine
describe.skipIf(!haveTmux)('typing into the pane over real tmux (send-keys -H, out of copy mode)', () => {
  const keys = (socket: string) => tmuxKeys({ tmux: TMUX, configPath: CONF, socket, env: tmuxEnv() })
  const text = (s: string) => new TextEncoder().encode(s)
  const paneId = (p: ReturnType<typeof rawPane>) =>
    p.tm('display-message', '-p', '-t', '=agent:', '#{pane_id}').stdout.toString().trim()
  // the pane's shell sets raw mode and then becomes `cat`: once tmux says the pane runs cat, one probe byte must arrive
  async function ready(p: ReturnType<typeof rawPane>) {
    await waitFor(
      () => p.tm('display-message', '-p', '-t', '%0', '#{pane_current_command}').stdout.toString().trim() === 'cat',
      t(8000),
      'the pane to run cat',
    )
    await keys(p.socket).writeKeys('agent', paneId(p), text('\x00'))
    await waitFor(() => p.typed().length === 1, t(8000), 'the probe byte')
    return 1
  }
  const typedAfter = (p: ReturnType<typeof rawPane>, base: number) => p.typed().subarray(base)

  test('the whole path: a type view takes keys into the real pane, a view-only one does not, and the owner mark is set', async () => {
    const p = rawPane()
    const base = await ready(p)
    const k = keys(p.socket)
    const clock = fakeClock()
    const sent: Array<Record<string, unknown> & { type: string }> = []
    const svc = new TermService({
      clock,
      log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
      send: (f: Frame) => {
        sent.push(f as never)
        return true
      },
      openSource: opener(p.socket),
      audit: new TermAudit(new Database(':memory:')),
      sessionOf: (t) => (t === 'main' ? 'agent' : null),
      writeKeys: k.writeKeys,
      noteTyping: k.noteTyping,
      clearTyping: k.clearTyping,
    })
    stops.push(() => svc.stopAll('restart'))
    const view = 'tm_01HXTEST000000000000000001'
    const watch = 'tm_01HXTEST000000000000000002'
    await svc.open({ term_id: view, target: 'main', tier: 'view' }, DEV)
    await svc.open({ term_id: watch, target: 'main', tier: 'type' }, DEV)
    const b64 = (s: string) => Buffer.from(s).toString('base64url')
    await svc.input({ term_id: view, n: 1, bytes_b64: b64('NOT-FROM-T1') }, DEV)
    await svc.input({ term_id: watch, n: 1, bytes_b64: b64('from-t2 ') }, DEV)
    await svc.input({ term_id: watch, n: 1, bytes_b64: b64('REPLAY') }, DEV) // a duplicate n
    await svc.input({ term_id: watch, n: 3, bytes_b64: b64('GAP') }, DEV)
    await svc.input({ term_id: watch, n: 2, bytes_b64: b64('next') }, DEV)
    await waitFor(() => typedAfter(p, base).toString() === 'from-t2 next', t(8000), 'the keys')
    expect(sent.filter((f) => f.type === 'term.input_ack' && f.term_id === watch).map((f) => f.n)).toEqual([1, 1, 1, 2])
    // the control client is a control client, so watching and typing are not "a client at the keyboard"...
    expect(
      parseClientActivity(
        p.tm(...new TmuxCommands(TMUX, CONF, 'agent', p.socket).listClientsActivity().slice(5)).stdout.toString(),
      ),
    ).toEqual([])
    // ...and the owner mark is what the supervisor reads
    await waitFor(
      () =>
        /^\d+$/.test(p.tm('show-options', '-qv', '-t', '=agent:', `@${REMOTE_TYPED_OPTION}`).stdout.toString().trim()),
      t(8000),
      'the owner mark',
    )
    // the last type view closing removes the mark: the supervisor must not read it afterwards
    svc.close(watch, DEV)
    await waitFor(
      () => p.tm('show-options', '-qv', '-t', '=agent:', `@${REMOTE_TYPED_OPTION}`).stdout.toString().trim() === '',
      t(8000),
      'the mark to be cleared',
    )
  })
})
