// ci-requires: tmux
// (CI deals this file only to a machine that has tmux 3.2+: docs/CI-MACHINES.md, "Tools a test file needs".)
// The terminal view against a REAL tmux on a private socket (talos-test-<pid>-<n>, never the owner's `talos`): the control-mode
// reader, the keyframe with its history, the order of live output, the skip ahead after an overrun, a pane that changes size
// or ends, and the control client stopping with the last viewer. The pane prints what the test writes into a fifo, so a test
// says exactly what the pane shows. The clock is a fake one (the 16 ms coalescing, the idle times); waits are for data to arrive.

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, write } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { b64urlDecode, type Frame } from '@talos-app/protocol'
import { fakeClock, t, testTmuxSocket, waitFor } from '@talos-app/testkit'
import {
  parseClientActivity,
  REMOTE_TYPED_OPTION,
  TmuxCommands,
  versionIsSupported,
} from '../../src/supervisor/tmux-commands.ts'
import { TermAudit } from '../../src/term/audit.ts'
import { type PaneSource, tmuxSourceOpener } from '../../src/term/control.ts'
import { TermService } from '../../src/term/service.ts'
import { tmuxKeys } from '../../src/term/wiring.ts'

setDefaultTimeout(t(300_000)) // the waits below scale with the machine; so does the limit on the whole test

const CONF = resolve(import.meta.dir, '../../../desktop/Resources/tmux.conf')
const TMUX = spawnSync('sh', ['-c', 'command -v tmux']).stdout?.toString().trim() ?? ''
const haveTmux = TMUX !== '' && versionIsSupported(spawnSync(TMUX, ['-V']).stdout?.toString() ?? '')
/** This tmux has the `bracket_paste_flag` format (tmux 3.4, as on Ubuntu 24.04, has not: it reads empty there, so a keyframe cannot carry it). */
const knowsBracketPaste = ((): boolean => {
  if (!haveTmux) return false
  const s = testTmuxSocket(`bp-probe-${process.pid}`)
  const tm = (...a: string[]) => spawnSync(TMUX, ['-L', s, '-f', '/dev/null', ...a], { env: process.env })
  tm('new-session', '-d', '-s', 'p', 'sleep 5')
  const v = tm('display-message', '-p', '-t', 'p', '#{bracket_paste_flag}').stdout?.toString().trim() ?? ''
  tm('kill-server')
  return v !== ''
})()
const writeAsync = promisify(write) as unknown as (fd: number, data: string | Uint8Array) => Promise<unknown>
const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
const dec = new TextDecoder()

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

/** A tmux server of its own with a session `agent` whose pane prints whatever is written to `write()`. */
/** `raw`: the pty does not translate output (`stty -opost`), so every byte written to the pane comes out as one byte, whatever the load. */
function pane(opts: { cols?: number; rows?: number; session?: string; raw?: boolean } = {}) {
  const socket = testTmuxSocket(`${process.pid}-${n++}`)
  sockets.push(socket)
  const dir = mkdtempSync(join(tmpdir(), 'talos-term-'))
  dirs.push(dir)
  const fifo = join(dir, 'feed')
  spawnSync('mkfifo', [fifo])
  const session = opts.session ?? 'agent'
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
      session,
      '-x',
      String(opts.cols ?? 80),
      '-y',
      String(opts.rows ?? 10),
      `${opts.raw ? 'stty -opost; ' : ''}exec cat ${fifo}`,
    ],
    { env: tmuxEnv() },
  )
  if (r.status !== 0) throw new Error(`tmux new-session failed: ${r.stderr}`)
  // the writer end stays open for the whole test: cat would end at the first close
  const fd = openSync(fifo, 'w')
  fds.push(fd)
  const tm = (...args: string[]) => spawnSync(TMUX, ['-L', socket, '-f', CONF, ...args], { env: tmuxEnv() })
  return {
    socket,
    session, // asynchronous on purpose: a blocking write into a full fifo would stop this process reading the control client, and tmux would
    // stop reading the pane: the test would be the stall the product must never have
    write: async (s: string | Uint8Array) => void (await writeAsync(fd, s)),
    tm,
  }
}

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
async function source(socket: string, session = 'agent'): Promise<PaneSource> {
  const s = await opener(socket)(session)
  if ('error' in s) throw new Error(`no source: ${s.error}`)
  stops.push(() => s.close())
  return s
}
const collect = (s: PaneSource) => {
  const got: number[] = []
  s.onOutput((d) => got.push(...d))
  return got
}
/** Index of the first byte where `got` and `want` differ, or of the end of the shorter one if one is a prefix of the other and longer; -1 when equal over `want`'s length. */
function firstDiff(got: number[], want: number[]): number {
  for (let i = 0; i < want.length; i++) if (got[i] !== want[i]) return i
  return -1
}
/** A readable account of where the received bytes part from the sent ones: lengths and a hex window around the first mismatch. */
function hexDiff(got: number[], want: number[]): string {
  let i = firstDiff(got, want)
  if (i === -1 && got.length !== want.length) i = want.length
  const hex = (a: number[]) =>
    a
      .slice(Math.max(0, i - 12), i + 12)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
  return `got ${got.length} bytes, sent ${want.length}; first difference at ${i}; got [${hex(got)}] sent [${hex(want)}]`
}
const rowsOf = (frame: Uint8Array) =>
  dec
    .decode(frame)
    // eslint-disable-next-line no-control-regex
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escapes is the point
    .replace(/\x1b(?:\[[0-9;?]*[A-Za-z]|c)/g, '|')
    .split('|')
    .join('')
    .split('\r\n')

// skip: tmux 3.2 or newer is not installed on this machine
describe.skipIf(!haveTmux)('the control-mode reader (real tmux, private socket)', () => {
  test('live output arrives in order, byte for byte, with UTF-8 and escapes intact, and the offset counts it', async () => {
    // raw pane: the pty does no \n to \r\n translation, because under load that translation has been seen to emit the \r twice
    // (0d 0d 0a, Q-TMR); the stream must carry exactly the bytes written, and the decoder never adds or drops one
    const p = pane({ raw: true })
    const s = await source(p.socket)
    const got = collect(s)
    const want: number[] = []
    const put = async (b: Uint8Array) => {
      want.push(...b)
      await p.write(b)
    }
    const text = new TextEncoder()
    for (let i = 1; i <= 120; i++) await put(text.encode(`line ${i} café € \x1b[1mbold\x1b[0m \\ done\n`))
    // wait for the CONTENT (the sent bytes are all in, in order), not for a length: a length can be reached with a wrong byte in it
    await waitFor(() => got.length >= want.length && firstDiff(got, want) === -1, t(8000), 'the pane output').catch(
      (e) => {
        throw new Error(`${e instanceof Error ? e.message : e}: ${hexDiff(got, want)}`)
      },
    )
    // a late extra byte would show up now, so let the stream settle once more before the exact check
    await new Promise((r) => setTimeout(r, t(200)))
    if (firstDiff(got, want) !== -1 || got.length !== want.length)
      throw new Error(`stream differs: ${hexDiff(got, want)}`)
    expect(got).toEqual(want)
    expect(s.offset()).toBe(want.length)
  })

  test('a keyframe has the history above the screen, the screen, and the cursor, and is exact for its offset while output pours in', async () => {
    const p = pane({ cols: 60, rows: 8 })
    const s = await source(p.socket)
    const got = collect(s)
    let i = 0
    const burst = async (k: number) => {
      for (let j = 0; j < k; j++) await p.write(`number ${String(++i).padStart(4, '0')} text\n`)
    }
    await burst(60) // well past 8 rows: most of it is history
    await waitFor(() => s.offset() === 60 * 18, t(5000), 'all sixty lines read') // 60 x 'number NNNN text\\r\\n'
    for (let round = 0; round < 6; round++) {
      await burst(25)
      const snap = await s.snapshot()
      expect(snap).not.toBeNull()
      const { at, bytes } = snap as { at: number; bytes: Uint8Array }
      expect(got.length).toBeGreaterThanOrEqual(at) // everything before `at` was delivered before the picture
      const prefix = dec.decode(Uint8Array.from(got.slice(0, at)))
      const want = prefix.split('\r\n').filter((l) => l !== '')
      const have = rowsOf(bytes).filter((l) => l !== '')
      // the picture is exactly what the stream said up to `at`: every line, the oldest included (history), nothing after
      expect(have).toEqual(want)
      expect(want.length).toBeGreaterThan(8)
      const t = dec.decode(bytes)
      expect(t.startsWith('\x1bc\x1b[H\x1b[2J\x1b[3J')).toBe(true)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape is the point
      expect(t).toMatch(/\x1b\[\d+;\d+H$/)
    }
  })
})

/** A pane whose program is `cat` on its own tty: what is typed into it comes back on the screen. */
function typingPane() {
  const socket = testTmuxSocket(`${process.pid}-${n++}`)
  sockets.push(socket)
  const r = spawnSync(
    TMUX,
    ['-L', socket, '-f', CONF, 'new-session', '-d', '-s', 'agent', '-x', '80', '-y', '10', 'exec cat'],
    {
      env: tmuxEnv(),
    },
  )
  if (r.status !== 0) throw new Error(`tmux new-session failed: ${r.stderr}`)
  const cmds = new TmuxCommands(TMUX, CONF, 'agent', socket).withPane('%0')
  const run = (argv: string[]) => spawnSync(argv[0] as string, argv.slice(1), { env: tmuxEnv() })
  const screen = () =>
    spawnSync(TMUX, ['-L', socket, '-f', CONF, 'capture-pane', '-p', '-t', '%0'], { env: tmuxEnv() }).stdout.toString()
  return { socket, cmds, run, screen }
}

// skip: tmux 3.2 or newer is not installed on this machine
describe.skipIf(!haveTmux)("the agent's own keys still reach the pane while a view is open", () => {
  test("the supervisor's send-keys builders (literal text, Enter, hex bytes) succeed beside the view's control client", async () => {
    const p = typingPane()
    await source(p.socket) // the real control client of a view, attached
    const lit = p.run(p.cmds.sendLiteral('typed-literal'))
    expect([lit.status, lit.stderr.toString()]).toEqual([0, ''])
    const enter = p.run(p.cmds.sendEnter())
    expect(enter.status).toBe(0)
    const hex = p.run(p.cmds.sendBytesLeavingMode(new TextEncoder().encode('typed-hex')))
    expect([hex.status, hex.stderr.toString()]).toEqual([0, ''])
    await waitFor(
      () => p.screen().includes('typed-literal') && p.screen().includes('typed-hex'),
      t(5000),
      'the typed text on screen',
    )
  })
})

// skip: tmux 3.2 or newer is not installed on this machine
describe.skipIf(!haveTmux)('a viewer is not the owner being there', () => {
  const activities = (p: ReturnType<typeof pane>) =>
    parseClientActivity(
      p.tm(...new TmuxCommands(TMUX, CONF, 'agent', p.socket).listClientsActivity().slice(5)).stdout.toString(),
    )

  test('while a view is open clientActivities is empty, and a client at a keyboard still counts', async () => {
    const p = pane()
    expect(activities(p)).toEqual([])
    await source(p.socket) // the viewer's control client
    expect(p.tm('list-clients', '-F', '#{client_pid}').stdout.toString().trim()).not.toBe('') // it is attached
    expect(activities(p)).toEqual([]) // and the startup, restart and idle checks do not see it
    // an iTerm2-like client: control mode too (`tmux -CC` is `-C` with a terminal behind it), but not the view's own marker, so
    // someone is at that keyboard and it counts
    const iterm = spawn(TMUX, ['-L', p.socket, '-C', 'attach', '-t', '=agent'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...tmuxEnv(), TERM: 'xterm-256color' },
    })
    stops.push(() => iterm.kill('SIGTERM'))
    await waitFor(() => (activities(p) ?? []).length === 1, t(5000), 'the iTerm2-like control client counted')
    expect(p.tm('list-clients', '-F', '#{client_control_mode}').stdout.toString().trim().split('\n')).toEqual([
      '1',
      '1',
    ])
    iterm.kill('SIGTERM')
    await waitFor(() => (activities(p) ?? []).length === 0, t(5000), 'the iTerm2-like client gone')
    // control: a client with a terminal (what the Mac app's view is) is someone who could type, and is counted
    // a client with a terminal of its own: the pane of a SECOND private tmux server is a pty, and the attach runs in it (no python or
    // script(1): neither gets a pty from a pipe, and python may be a stub). Closing that server ends the client.
    const host = `${p.socket}-host`
    sockets.push(host)
    // '=agent' quoted: the pane's shell may be zsh, which expands a bare =word
    const attach = [
      'env',
      '-u',
      'TMUX',
      '-u',
      'TMUX_PANE',
      TMUX,
      '-L',
      p.socket,
      '-f',
      CONF,
      'attach',
      '-t',
      "'=agent'",
    ].join(' ')
    const started = spawnSync(
      TMUX,
      ['-L', host, '-f', CONF, 'new-session', '-d', '-s', 'host', '-x', '80', '-y', '10', attach],
      {
        env: tmuxEnv(),
      },
    )
    expect(started.status).toBe(0)
    await waitFor(() => (activities(p) ?? []).length === 1, t(5000), 'the client with a terminal')
  })
})

// skip: tmux 3.2 or newer is not installed on this machine
describe.skipIf(!haveTmux)('the terminal view service over real tmux', () => {
  function service(socket: string) {
    const clock = fakeClock()
    const sent: Array<Record<string, unknown> & { type: string }> = []
    const svc = new TermService({
      clock,
      log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
      send: (f: Frame) => {
        sent.push(f as never)
        return true
      },
      openSource: opener(socket),
      audit: new TermAudit(new Database(':memory:')),
      sessionOf: (t) => (t === 'main' ? 'agent' : null),
    })
    stops.push(() => svc.stopAll('restart'))
    return { clock, sent, svc }
  }
  const of = (sent: Array<{ type: string }>, type: string) =>
    sent.filter((f) => f.type === type) as Array<Record<string, unknown> & { type: string }>
  const bytes = (f: Record<string, unknown>) => b64urlDecode(f.bytes_b64 as string)

  test('the pane being killed closes every view with pane_gone', async () => {
    const p = pane()
    const { svc, sent } = service(p.socket)
    await svc.open({ term_id: 'tm_01HXTEST000000000000005', target: 'main' }, DEV)
    await waitFor(() => of(sent, 'term.key').length === 1, t(8000), 'the keyframe')
    p.tm('kill-session', '-t', '=agent')
    await waitFor(() => of(sent, 'term.closed').length === 1, t(8000), 'the close')
    expect(of(sent, 'term.closed')[0]?.why).toBe('pane_gone')
    expect(svc.viewCount()).toBe(0)
  })
})

// skip: tmux 3.2 or newer is not installed on this machine
describe.skipIf(!haveTmux)('typing into the pane over real tmux (send-keys -H, out of copy mode)', () => {
  const keys = (socket: string) => tmuxKeys({ tmux: TMUX, configPath: CONF, socket, env: tmuxEnv() })
  const bytes = (...b: number[]) => Uint8Array.from(b)
  const text = (s: string) => new TextEncoder().encode(s)
  const paneId = (p: ReturnType<typeof rawPane>) =>
    p.tm('display-message', '-p', '-t', '=agent:', '#{pane_id}').stdout.toString().trim()
  const inMode = (p: ReturnType<typeof rawPane>) =>
    p.tm('display-message', '-p', '-t', '%0', '#{pane_in_mode}').stdout.toString().trim()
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

  test('bytes arrive in the pane exactly: control bytes, escapes, UTF-8, a trailing semicolon and tmux format text', async () => {
    const p = rawPane()
    const base = await ready(p)
    const k = keys(p.socket)
    const sample = Uint8Array.from([
      ...bytes(0x1b, 0x5b, 0x41, 0x03, 0x09, 0x0d, 0x7f), // Up, ^C, Tab, Enter, DEL (raw mode: no signal, no echo)
      ...text('café € ; ls; #{pane_id} \\ "q" \'s\' $HOME ~ {x}; '),
      ...bytes(0xe2, 0x82), // half of a euro sign: tmux must not "repair" it
    ])
    expect(await k.writeKeys('agent', paneId(p), sample)).toBe(true)
    await waitFor(() => typedAfter(p, base).length >= sample.length, t(8000), 'the bytes')
    expect([...typedAfter(p, base)]).toEqual([...sample])
  })

  test('a pane left in copy mode (the owner scrolled) is left first, and the bytes still arrive as typing', async () => {
    const p = rawPane()
    const base = await ready(p)
    p.tm('copy-mode', '-t', '%0')
    expect(inMode(p)).toBe('1')
    expect(await keys(p.socket).writeKeys('agent', paneId(p), text('after-scroll'))).toBe(true)
    await waitFor(() => typedAfter(p, base).length >= 'after-scroll'.length, t(8000), 'the bytes')
    expect(typedAfter(p, base).toString()).toBe('after-scroll')
    expect(inMode(p)).toBe('0')
    // control: the same bytes sent WITHOUT leaving the mode are swallowed by it (copy mode reads them as its own commands)
    p.tm('copy-mode', '-t', '%0')
    const before = p.typed().length
    p.tm('send-keys', '-t', '%0', '-H', ...[...text('swallowed')].map((b) => b.toString(16)))
    p.tm('send-keys', '-t', '%0', '-X', 'cancel')
    expect(p.typed().length).toBe(before)
  })

  test('the whole path: a type view takes keys into the real pane, a view-only one does not, and the owner mark is set', async () => {
    const p = rawPane()
    const base = await ready(p)
    const k = keys(p.socket)
    const clock = fakeClock()
    const sent: Array<Record<string, unknown> & { type: string }> = []
    const svc = new TermService({
      clock,
      log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
      send: (f: Frame) => (sent.push(f as never), true),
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
