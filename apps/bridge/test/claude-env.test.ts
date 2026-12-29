import { expect, test } from 'bun:test'
import { stripClaudeMarkers } from '../src/claude-env.ts'

const POLLUTED: Record<string, string> = {
  CLAUDE_CODE_CHILD_SESSION: '1',
  CLAUDE_CODE_SESSION_ID: '0f1e2d3c-4b5a-4968-8776-655443322110',
  CLAUDE_CODE_SESSION_ATTENDED: '1',
  CLAUDE_CODE_BRIDGE_SESSION_ID: 'bridge_x',
  CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/s.sock',
  CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
  CLAUDE_CODE_EXECPATH: '/home/alex/.local/bin/claude',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
  CLAUDE_CODE_SSE_PORT: '5555',
  CLAUDE_CODE_SOMETHING_NEW: '1',
  CLAUDECODE: '1',
  CLAUDE_PID: '123',
  CLAUDE_EFFORT: 'high',
  TMUX: '/tmp/tmux-1/x,1,0',
  TMUX_PANE: '%3',
}
const KEEP: Record<string, string> = {
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
}

test('drops every marker, keeps PATH, HOME, the keep-list and unrelated CLAUDE_ variables', () => {
  const out = stripClaudeMarkers({
    PATH: '/usr/bin',
    HOME: '/home/alex',
    CLAUDE_CONFIG_DIR: '/c',
    ...POLLUTED,
    ...KEEP,
  })
  for (const k of Object.keys(POLLUTED)) expect(out[k]).toBeUndefined()
  expect(out.PATH).toBe('/usr/bin')
  expect(out.HOME).toBe('/home/alex')
  expect(out.CLAUDE_CONFIG_DIR).toBe('/c')
  expect(out.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000')
  expect(out.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('64000')
})
