// tmux control mode, read as BYTES (src/term/control.ts): the escapes, a chunk that ends anywhere, the replies to our own commands
// and not to the attach, and the keyframe that redraws a pane. The `%output` lines below are byte copies of what tmux 3.8 printed
// for the commands noted beside them (a real run, see tmux-real.test.ts for the live one).
import { describe, expect, test } from 'bun:test'
import {
  ControlParser,
  controlCommands,
  isAllowedControlCommand,
  keyframeBytes,
  writeControl,
} from '../../src/term/control.ts'

const enc = new TextEncoder()
const dec = new TextDecoder()
const bytes = (...parts: Array<string | number[]>) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...enc.encode(p)] : p)))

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
})

describe('keyframeBytes', () => {
  const rows = (...l: string[]) => l.map((x) => enc.encode(x))

  const flags = {
    alt: false,
    cursorHidden: false,
    appCursor: false,
    appKeypad: false,
    bracketedPaste: false,
    region: null as [number, number] | null,
  }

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
})
