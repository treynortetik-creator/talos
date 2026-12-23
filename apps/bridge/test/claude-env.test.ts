// The agent session must not inherit another Claude session's markers: Claude Code 2.1.317 reads an inherited
// CLAUDE_CODE_CHILD_SESSION as "I am a child" and stops saving the transcript (2026-11-03). Mirrors the Mac app's
// ClaudeEnvScrub (apps/desktop); the two lists are pinned by their own tests.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { psShowsChildEnv, stripClaudeMarkers } from '../src/claude-env.ts'
import { runCli } from '../src/cli.ts'
import { paths } from '../src/config.ts'
import { readStatusFile, STATUS_KEYS } from '../src/status-file.ts'
import { type Harness, startHarness, waitFor, writeKit } from './helpers.ts'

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

describe('stripClaudeMarkers', () => {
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
})

describe('talos-app start, as a real process', () => {
  test('the claude it launches does not see the markers of the shell that ran start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cenv-'))
    const agent = join(dir, 'agent')
    Bun.spawnSync(['mkdir', '-p', agent])
    writeKit(agent)
    writeFileSync(
      join(agent, '.mcp.json'),
      JSON.stringify({
        mcpServers: { 'talos-app': { command: 'bun', args: ['run', '--cwd', '/x', '--silent', 'start'], env: {} } },
      }),
    )
    const out = join(dir, 'env.txt')
    writeFileSync(join(dir, 'claude'), `#!/bin/sh\nenv > ${out}\n`)
    chmodSync(join(dir, 'claude'), 0o755)
    const run = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'run',
        '--no-install',
        join(import.meta.dir, '..', 'src', 'cli.ts'),
        'start',
        '--agent-dir',
        agent,
      ],
      {
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          HOME: dir,
          TALOS_APP_HOME: join(dir, 'app'),
          ...POLLUTED,
          ...KEEP,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    expect(run.exitCode).toBe(0)
    const seen = readFileSync(out, 'utf8')
    expect(seen).toContain('TALOS_APP_BRIDGE=1')
    for (const k of Object.keys(POLLUTED)) expect(seen).not.toMatch(new RegExp(`^${k}=`, 'm'))
    expect(seen).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000')
  })
})

describe('the bridge records whether its session is polluted', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })

  // Claude Code leaves its markers out of the MCP children it starts, so the bridge's own environment and its
  // parent's are clean even when claude itself was launched polluted. The marker is up the tree.
  // Capability probe: some hosts (a launchd service on CI) never show another process's environment through `ps eww`, so a
  // real-tree check can only read false there. Skip those cases, loudly; the product answers 'unknown' on such a host.
  const psCanReadEnv = psShowsChildEnv()
  if (!psCanReadEnv)
    console.warn(
      'SKIPPING real-process-tree marker tests: `ps eww` does not show a child process environment on this host (probe TALOS_PROBE=1 not visible)',
    )

  test('a real live bridge started under the marker writes it into status.json', async () => {
    const was = process.env.CLAUDE_CODE_CHILD_SESSION
    process.env.CLAUDE_CODE_CHILD_SESSION = '1'
    try {
      h = await startHarness()
      await waitFor(() => readStatusFile(paths(h?.home ?? '').status) !== undefined, 3000, 'status.json')
      expect(readStatusFile(paths(h.home).status)?.claude_session_marker_inherited).toBe(true)
      expect(STATUS_KEYS).toContain('claude_session_marker_inherited')
    } finally {
      if (was === undefined) delete process.env.CLAUDE_CODE_CHILD_SESSION
      else process.env.CLAUDE_CODE_CHILD_SESSION = was
    }
  })
})

describe('the doctor row', () => {
  const rowFor = async (marker: boolean | 'unknown') => {
    const home = join(mkdtempSync(join(tmpdir(), 'cenv-doc-')), 'app')
    mkdirSync(home, { recursive: true })
    writeFileSync(
      paths(home).status,
      JSON.stringify({
        v: 1,
        pid: process.pid,
        instance: 'i',
        started_at: new Date().toISOString(),
        mode: 'live',
        relay: { connected: true, last_connect_at: null, last_close_code: null },
        queue_depth: 0,
        unseen_oldest_at: null,
        permission_relay: false,
        permission_relay_declared: false,
        bridge_commit: null,
        ...(marker === undefined ? {} : { claude_session_marker_inherited: marker }),
        updated_at: new Date().toISOString(),
      }),
    )
    const out: string[] = []
    const io = {
      out: (l: string) => out.push(l),
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    }
    await runCli(['doctor', '--agent-dir', home], io, { TALOS_APP_HOME: home }, { alive: () => true })
    return out.join('\n')
  }
  test('warns, with the fix, when the running session inherited the marker', async () => {
    const text = await rowFor(true)
    expect(text).toMatch(/warn\s+transcript saving: transcripts are not being saved/)
    expect(text).toContain('Restart the session from the Mac app')
  })
})
