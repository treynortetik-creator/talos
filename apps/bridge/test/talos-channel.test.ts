// Dante's setup (2026-11-19): Main ran a whole morning without `--dangerously-load-development-channels server:talos-app`.
// Every outbound tool worked; nothing the owner sent was pushed in. The live bridge now reads its claude's launch at start,
// says it loudly in the log, writes it to status.json (talos_channel), and `doctor` FAILs and `status` says FAIL on it.
import { describe, expect, test } from 'bun:test'
import { type ProcReader, talosChannelState } from '../src/claude-env.ts'

/** A fake process tree: pid -> [parent, command line, program]. The bridge is pid 100. */
function tree(t: Record<number, [number, string, string?]>): ProcReader {
  return {
    parentOf: (pid) => t[pid]?.[0],
    envText: (pid) => `${t[pid]?.[1] ?? ''} PATH=/usr/bin`,
    commandText: (pid) => t[pid]?.[1] ?? '',
    executable: (pid) => t[pid]?.[2] ?? '',
  }
}
const FLAG = '--dangerously-load-development-channels server:talos-app'

describe('talosChannelState: the claude above the bridge, read once', () => {
  const NATIVE = '/Users/alex/.local/share/claude/versions/2.1.322'
  const under = (claude: string, program = NATIVE) =>
    tree({
      100: [101, 'bun run --cwd /x --silent start'],
      101: [102, 'bash -c bun run start'],
      102: [103, claude, program],
      103: [1, '/bin/zsh -l'],
    })

  test('on with the development-channels flag; off without it, with only other channels, or with --channels', () => {
    expect(talosChannelState({}, under(`/opt/homebrew/bin/claude --model opus ${FLAG}`), 100)).toBe('on')
    expect(talosChannelState({}, under(`claude --channels server:talos-app --continue`), 100)).toBe('off')
    expect(talosChannelState({}, under('claude --model opus --continue'), 100)).toBe('off')
    expect(
      talosChannelState(
        {},
        under('claude --dangerously-load-development-channels plugin:imessage@claude-plugins'),
        100,
      ),
    ).toBe('off')
  })

  // npm's Claude Code sets process.title to "claude", which wipes its arguments from ps: a bare line from Node says nothing.
  test('a bare `claude` line: off from Claude Code’s own binary, unknown from Node or a program that cannot be read', () => {
    expect(talosChannelState({}, under('claude', NATIVE), 100)).toBe('off')
    expect(talosChannelState({}, under('/usr/local/bin/claude ', '/usr/local/bin/claude'), 100)).toBe('off')
    expect(talosChannelState({}, under('claude', '/usr/bin/node'), 100)).toBe('unknown')
    expect(talosChannelState({}, under('claude', 'node'), 100)).toBe('unknown') // a Mac's ps -o comm=
    expect(talosChannelState({}, under('claude', '/opt/node22/bin/node22'), 100)).toBe('unknown')
    expect(talosChannelState({}, under('claude', ''), 100)).toBe('unknown')
  })
})
