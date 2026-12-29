// Claude Code starts the talos-app MCP server with the PATH of the session, and Main can start with a bare one (2026-11-09: "Executable not
// found in $PATH: bun", the bridge never ran). The entry install-mcp, adopt and onboarding write names bun by its absolute path and carries a
// PATH that has bun's folder; talos-app doctor flags a bare `bun` (or any command that is not absolute) and says how to fix it.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runCli } from '../src/cli.ts'
import { mcpEntry, mergeMcpConfig } from '../src/mcp-config.ts'
import { type Harness, startHarness } from './helpers.ts'

const BRIDGE_DIR = resolve(import.meta.dir, '..')
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function cliIO() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}
const env = (hh: Harness) => ({ TALOS_APP_HOME: hh.home, TALOS_APP_RELAY_URL: hh.relay.httpUrl })

describe('the entry written for the talos-app MCP server', () => {
  test('a PATH the owner put in the entry is kept, but the one an earlier Talos wrote is migrated away', () => {
    const mine = { mcpServers: { 'talos-app': { command: 'bun', args: [], env: { PATH: '/my/path', MINE: '1' } } } }
    const kept = mergeMcpConfig(mine, mcpEntry(BRIDGE_DIR, '/home/app', '/agent', '/opt/bun/bin/bun')).config
    const e = (kept.mcpServers as Record<string, { command: string; env: Record<string, string> }>)['talos-app']
    expect(e.env.PATH).toBe('/my/path')
    expect(e.env.MINE).toBe('1')
    expect(e.command).toBe('/opt/bun/bin/bun')
    const ours = {
      mcpServers: {
        'talos-app': {
          command: '/opt/bun/bin/bun',
          args: ['run', '--cwd', BRIDGE_DIR, '--silent', 'src/server.ts'],
          env: {
            PATH: '/opt/bun/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
            TALOS_APP_HOME: '/home/app',
            KEEP: 'y',
          },
        },
      },
    }
    const m = mergeMcpConfig(ours, mcpEntry(BRIDGE_DIR, '/home/app', '/agent', '/opt/bun/bin/bun'))
    const g = (m.config.mcpServers as Record<string, { args: string[]; env: Record<string, string> }>)['talos-app']
    expect(m.changed).toBe(true)
    expect(g.env.PATH).toBeUndefined()
    expect(g.env.KEEP).toBe('y')
    expect(g.args.at(-1)).toBe(`${BRIDGE_DIR}/src/server.ts`)
  })
})

describe('talos-app doctor and the older entry form', () => {
  const oldEntry = (agent: string) => ({
    command: process.execPath,
    args: ['run', '--cwd', BRIDGE_DIR, '--silent', 'src/server.ts'],
    env: { TALOS_AGENT_DIR: agent },
  })
  const withOld = (agent: string) =>
    writeFileSync(
      join(agent, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'talos-app': oldEntry(agent), other: { command: 'npx', args: ['x'] } } }),
    )

  test('doctor --fix-mcp rewrites the entry in the current form, keeps the other servers, and the row goes away', async () => {
    h = await startHarness({ startBridge: false })
    const agent = mkdtempSync(join(tmpdir(), 'talos-agent-'))
    withOld(agent)
    const fix = cliIO()
    await runCli(['doctor', '--agent-dir', agent, '--fix-mcp'], fix.io, env(h))
    expect(fix.out.find((l) => l.includes('.mcp.json entry fix'))).toContain('rewrote the talos-app entry')
    expect(fix.out.some((l) => l.includes('.mcp.json entry form'))).toBe(false)
    const cfg = JSON.parse(readFileSync(join(agent, '.mcp.json'), 'utf8'))
    expect(cfg.mcpServers['talos-app'].args).toEqual([
      '--no-env-file',
      `--config=${BRIDGE_DIR}/bunfig.toml`,
      `${BRIDGE_DIR}/src/server.ts`,
    ])
    expect(cfg.mcpServers.other).toEqual({ command: 'npx', args: ['x'] })
    const again = cliIO()
    await runCli(['doctor', '--agent-dir', agent, '--fix-mcp'], again.io, env(h))
    expect(again.out.find((l) => l.includes('.mcp.json entry fix'))).toContain('already current')
  })
})
