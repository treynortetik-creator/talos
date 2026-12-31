// The agent's browser tools: the pinned @playwright/mcp behind Talos's lock (tool-server.ts), entered once in the list of added tools (mcp-added/) and pointed at
// Talos's own browser. It is then a tool like any the owner added: he can switch it off or remove it, and a removed one stays
// removed (the mark file). A browser server that Claude or the owner already set up is left to do the job.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MCP_ADDED_WORDING } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { addedMcpServers, addMcpServer } from '../mcp-added/store.ts'
import { bridgeBunfig, bunPath } from '../mcp-config.ts'
import { claudeJsonHome, mcpEntries } from '../supervisor/worker-mcp.ts'
import { BROWSER_PORT } from './chrome.ts'

export const BROWSER_TOOL = 'browser'
export const BROWSER_TOOL_MARK = 'browser-tool-added'
/** A server that already drives a browser: our DevTools port, or a Playwright server's usual one. */
const BROWSER_SERVER = /(?::|--port(?:=|","))(?:9333|8931)(?!\d)/

type Places = {
  /** The Talos folder. */
  home: string
  agentDir: string | undefined
  userHome: string
  env: Record<string, string | undefined>
}

const claudeServers = (o: Places) => {
  const claudeDir = mainClaudeDir(o.env as Record<string, string>, o.userHome)
  return mcpEntries(o.agentDir ?? o.userHome, claudeJsonHome(o.env, o.userHome, claudeDir), claudeDir)
}

/** Does a tool connected by hand use this browser? It cannot ask for it (tool-wake.ts), so the browser has to be up for it at all times. */
export function connectedByHand(o: Places): boolean {
  const all = [...[...claudeServers(o).values()].map((e) => e.def as unknown), ...addedMcpServers(o.home)]
  return all.some((s) => {
    const said = JSON.stringify(s)
    return said.includes(`:${BROWSER_PORT}`) && !said.includes('/browser/tool-server.ts')
  })
}

export function addBrowserTool(
  o: Places & {
    /** The bridge clone: its node_modules hold the package. */
    bridgeDir: string
  },
): 'added' | 'skipped' | 'failed' {
  const mark = join(o.home, BROWSER_TOOL_MARK)
  if (existsSync(mark)) return 'skipped'
  const claude = claudeServers(o)
  const theirs = [...claude.values()].map((e) => e.def as unknown)
  if (
    claude.has(BROWSER_TOOL) ||
    [...theirs, ...addedMcpServers(o.home)].some((s) => BROWSER_SERVER.test(JSON.stringify(s)))
  )
    return 'skipped'
  // without the package the entry could never start. A first setup keeps the packages at the top of the code folder.
  const has = (dir: string) => existsSync(join(dir, 'node_modules', '@playwright', 'mcp', 'package.json'))
  if (!has(o.bridgeDir) && !has(join(o.bridgeDir, '..', '..'))) return 'failed'
  // outside the Talos folder proper, which a thread's session may not read, and beside the browser's profile
  const out = join(o.home, '..', 'browser', 'out')
  mkdirSync(out, { recursive: true, mode: 0o700 })
  const r = addMcpServer(o.home, {
    name: BROWSER_TOOL,
    type: 'stdio',
    command: bunPath(),
    // bun must read no .env or bunfig.toml of the folder a session starts it in, and must fetch no package
    args: [
      '--no-env-file',
      `--config=${bridgeBunfig(o.bridgeDir)}`,
      '--no-install',
      join(o.bridgeDir, 'src', 'browser', 'tool-server.ts'),
      `http://127.0.0.1:${BROWSER_PORT}`,
      out,
    ],
    env: {},
  })
  if (!r.ok && r.error !== MCP_ADDED_WORDING.taken) return 'failed'
  writeFileSync(mark, '', { mode: 0o600 })
  return r.ok ? 'added' : 'skipped'
}
