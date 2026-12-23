// tmux control mode, read as BYTES (src/term/control.ts): the escapes, a chunk that ends anywhere, the replies to our own commands
// and not to the attach, and the keyframe that redraws a pane. The `%output` lines below are byte copies of what tmux 3.8 printed
// for the commands noted beside them (a real run, see tmux-real.test.ts for the live one).
import { describe, expect, test } from 'bun:test'
import {
  attachArgs,
  ControlParser,
  controlCommands,
  isAllowedControlCommand,
  keyframeBytes,
  unescapeOutput,
  writeControl,
} from '../../src/term/control.ts'
import { Ring } from '../../src/term/ring.ts'

const enc = new TextEncoder()
const dec = new TextDecoder()
const bytes = (...parts: Array<string | number[]>) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...enc.encode(p)] : p)))

describe('unescapeOutput', () => {
  test('octal escapes become the byte, a backslash is \\134, and bytes above 0x7f pass through raw', () => {
    // printf '\033[31mred\033[0m caf\303\251 back\\slash \342\202\254\r\n' in a pane, as tmux 3.8 sent it (the line after "%output %0 ")
    const wire = bytes(
      '\\033[31mred\\033[0m caf',
      [0xc3, 0xa9],
      ' back\\134slash ',
      [0xe2, 0x82, 0xac],
      '\\015\\015\\012',
    )
    const raw = unescapeOutput(wire)
    expect(dec.decode(raw)).toBe('\x1b[31mred\x1b[0m café back\\slash €\r\r\n')
  })
})

describe('ControlParser', () => {
  const run = (chunks: Uint8Array[]) => {
    const p = new ControlParser()
    return chunks.flatMap((c) => p.push(c))
  }

  test('output lines for a pane, whatever the chunk boundaries (inside a line, an escape and a UTF-8 code point)', () => {
    const text = bytes('%output %3 hi \\033[1mcaf', [0xc3, 0xa9], '\\012\n%output %3 second\n')
    for (let cut = 1; cut < text.length; cut++) {
      const ev = run([text.slice(0, cut), text.slice(cut)])
      const out = ev.filter((e) => e.kind === 'output')
      expect(out.length).toBe(2)
      expect(dec.decode((out[0] as { data: Uint8Array }).data), `cut ${cut}`).toBe('hi \x1b[1mcafé\n')
      expect(dec.decode((out[1] as { data: Uint8Array }).data)).toBe('second')
    }
  })

  test('the reply to the attach itself (flags 0) is not an answer; the reply to our command (flags 1) is, with its lines', () => {
    const text = bytes(
      '%begin 1795785024 336 0\n%end 1795785024 336 0\n%session-changed $0 agent\n',
      '%begin 1795785024 338 1\n%0 100 30\n%end 1795785024 338 1\n',
    )
    const ev = run([text])
    const replies = ev.filter((e) => e.kind === 'reply') as Array<{ ok: boolean; lines: Uint8Array[] }>
    expect(replies.length).toBe(1)
    expect(replies[0]?.ok).toBe(true)
    expect(replies[0]?.lines.map((l) => dec.decode(l))).toEqual(['%0 100 30'])
  })
})

describe('keyframeBytes', () => {
  const rows = (...l: string[]) => l.map((x) => enc.encode(x))

  test('origin mode and insert mode are put back last, with the cursor placed for the origin when it is set', () => {
    const k = dec.decode(keyframeBytes(rows('a', 'b'), 3, 7, { ...flags, region: [5, 20], origin: true, insert: true }))
    const set = k.indexOf('\x1b[6;21r')
    expect(set).toBeGreaterThan(k.indexOf('b')) // after the rows, like the region
    expect(k.indexOf('\x1b[?6h')).toBeGreaterThan(set)
    expect(k).toContain('\x1b[3;4H') // row 7 is the 3rd row of the region (top row 5, 0-based): relative to the origin
    expect(k.endsWith('\x1b[4h')).toBe(true) // insert mode after everything was drawn
    const plain = dec.decode(keyframeBytes(rows('a'), 3, 7, { ...flags, origin: false, insert: false }))
    expect(plain).not.toContain('\x1b[?6h')
    expect(plain).not.toContain('\x1b[4h')
    expect(plain).toContain('\x1b[8;4H') // an absolute cursor when the origin is off
  })

  const flags = {
    alt: false,
    cursorHidden: false,
    appCursor: false,
    appKeypad: false,
    bracketedPaste: false,
    region: null as [number, number] | null,
  }

  test("the pane's own modes come back: alternate screen, a hidden cursor, a scroll region", () => {
    const k = dec.decode(keyframeBytes(rows('x'), 2, 3, { ...flags, alt: true, cursorHidden: true, region: [2, 19] }))
    expect(k.startsWith('\x1bc\x1b[?1049h')).toBe(true)
    expect(k).toContain('\x1b[?25l')
    // 1-based, AFTER the rows (set first, every row would be squeezed through it and the rows outside it left blank) and before the
    // cursor is placed (setting a region homes the cursor)
    const withRows = dec.decode(keyframeBytes(rows('first', 'last'), 2, 3, { ...flags, region: [2, 19] }))
    expect(withRows.indexOf('\x1b[3;20r')).toBeGreaterThan(withRows.indexOf('last'))
    expect(withRows.indexOf('\x1b[3;20r')).toBeLessThan(withRows.indexOf('\x1b[4;3H'))
    expect(k).toContain('\x1b[3;20r')
    expect(k.endsWith('\x1b[4;3H')).toBe(true)
    // and a plain pane has none of those
    const plain = dec.decode(keyframeBytes(rows('x'), 0, 0, flags))
    expect(plain).not.toMatch(/\?1049h|\?25l|\d;\d+r/)
  })

  test('too much history for one frame: the oldest lines go, the last rows (the screen) stay', () => {
    const many = rows(...Array.from({ length: 50 }, (_, i) => `line ${String(i).padStart(2, '0')} ${'x'.repeat(20)}`))
    const k = keyframeBytes(many, 0, 0, flags, 600)
    expect(k.length).toBeLessThanOrEqual(600)
    const t = dec.decode(k)
    expect(t).toContain('line 49')
    expect(t).not.toContain('line 00')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape is the point
    expect(t).toMatch(/\x1b\[3J(line \d\d x{20})/)
  })
})

describe('Ring', () => {
  test('absolute offsets: head counts every byte, start moves once the ring is full, and a slice wraps', () => {
    const r = new Ring(8)
    r.push(Uint8Array.of(1, 2, 3, 4, 5))
    expect([r.start, r.head]).toEqual([0, 5])
    r.push(Uint8Array.of(6, 7, 8, 9, 10))
    expect([r.start, r.head]).toEqual([2, 10])
    expect([...r.slice(2, 100)]).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
    expect([...r.slice(7, 2)]).toEqual([8, 9])
    expect([...r.slice(10, 5)]).toEqual([])
  })
})

describe("the control client's stdin: one writer, an allowlist", () => {
  test('anything else is refused: keys, pasting, buffers, resizing, a chain, an injected newline, other formats', () => {
    const refused = [
      'send-keys -t %0 -l rm',
      'send-keys -t %0 Enter',
      'send-keys -H -t %0 41',
      'paste-buffer -t %0',
      'set-buffer hello',
      'refresh-client -C 10x10',
      'resize-pane -t %0 -x 10',
      'resize-window -t %0 -x 10',
      'run-shell id',
      'kill-session -t =agent',
      'respawn-pane -k -t %0',
      'attach-session -t =agent',
      `${controlCommands.size('%0')}; send-keys -t %0 x`,
      `${controlCommands.size('%0')} ; send-keys -t %0 x`,
      `${controlCommands.size('%0')}\nsend-keys -t %0 x`,
      `${controlCommands.size('%0')}\r`,
      `\n${controlCommands.size('%0')}`,
      "display-message -p -t %0 '#{pane_width}' ; kill-server",
      "display-message -p -t %0 '#(id)'", // a shell command inside a format
      "display-message -p -t %0 '#{pane_current_command}'", // a format the view does not use
      "display-message -p -t %0:1 '#{pane_width} #{pane_height}'",
      "display-message -p -t %x '#{pane_width} #{pane_height}'",
      controlCommands.capture('%3', 1000).replace('-p', '-pb x'),
      'capture-pane -p -e -J -S -1000 -t %3 -b buf', // capture into a buffer (a write) is not the view's read
      "display-message -t %0 -p '#{pane_width} #{pane_height}'",
      '',
      "display-message -p -t =a;b: '#{pane_id} #{pane_width} #{pane_height}'",
    ]
    for (const c of refused) expect(isAllowedControlCommand(c), JSON.stringify(c)).toBe(false)
  })

  test('the single writer throws BEFORE writing a refused command, and writes an allowed one as one line', () => {
    const wrote: string[] = []
    const stdin = { write: (d: string) => void wrote.push(d) }
    for (const c of ['send-keys -t %0 x', `${controlCommands.size('%0')}\nsend-keys x`]) {
      expect(() => writeControl(stdin, c)).toThrow()
    }
    expect(wrote).toEqual([])
    writeControl(stdin, controlCommands.size('%0'))
    expect(wrote).toEqual([`${controlCommands.size('%0')}\n`])
  })

  test("the client is a control-mode client that ignores size, and is not attached read-only (a read-only client breaks the agent's own keys)", () => {
    const a = attachArgs({ configPath: '/c.conf', socket: 's' }, 'agent')
    expect(a).toEqual(['-L', 's', '-f', '/c.conf', '-C', 'attach', '-f', 'ignore-size', '-t', '=agent'])
    expect(attachArgs({ configPath: '/c.conf', socket: 's', extraArgs: ['-Z'] }, 'agent')).toContain('-Z') // a test seam: a flag tmux refuses
    expect(a).not.toContain('-r')
  })
})
