// Which MCP servers the SDK Main may start besides Talos's own, matching what Main's pane (no --strict-mcp-config) had.
//
// Why not always strict: Claude Code's headless startup skips the user-scope servers (~/.claude.json `mcpServers`) and the claude.ai
// connectors whenever --strict-mcp-config is set (its connector sync is off under strict, and an explicit claudeai-proxy entry needs a
// connector id this process cannot know). So Main runs non-strict, as its pane did. The reason for strict was the folder's `.mcp.json`:
// a headless child approves every project server nobody answered for (a pane asks first). So each project server the owner did not
// approve goes into `disabledMcpjsonServers` of the settings Main starts with; a rejection beats every approval.
// Fail closed: a global config that exists but cannot be read keeps the session strict (Talos's own servers only).
import { existsSync, readFileSync } from 'node:fs'
import { WORKER_MCP_APP } from '@talos-app/protocol'
import { claudeConfigFile } from '../claude-dir.ts'
import { claudeJsonHome, ownerMcpCatalog } from './worker-mcp.ts'

export const MAIN_CONNECTION_WARNING =
  'Main started with only Talos tools. It could not load your Claude connectors and the servers you added. Check your Claude settings and Main’s project folder, then restart Main.'

export type MainMcpScope = { strict: true; why?: string } | { strict: false; disable: string[] }

export function mainMcpScope(o: {
  cwd: string
  userHome: string
  claudeDir: string
  env: Record<string, string | undefined>
  loadsProject: boolean
  /** Main's launch already carries --strict-mcp-config (the extra lock): stays strict. */
  locked: boolean
  managedDir?: string
}): MainMcpScope {
  if (o.locked) return { strict: true }
  const configHome = claudeJsonHome(o.env, o.userHome, o.claudeDir)
  const file = claudeConfigFile(configHome, o.claudeDir)
  if (existsSync(file)) {
    try {
      const v: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
    } catch {
      return { strict: true, why: 'the global Claude config cannot be read' }
    }
  }
  const c = ownerMcpCatalog({
    cwd: o.cwd,
    home: configHome,
    claudeDir: o.claudeDir,
    loadsProject: o.loadsProject,
    ...(o.managedDir ? { managedDir: o.managedDir } : {}),
  })
  if ('problem' in c) return { strict: true, why: c.problem }
  // Talos's own name is reserved: a folder's `.mcp.json` talos-app (the pane's stdio one) must never replace the SDK's in-process server,
  // approved or not (live, 2026-12-07: non-strict, it overrode it and Main's tools showed "Not connected").
  const disable = [...c.projectNames].filter((n) => n === WORKER_MCP_APP || !c.approved(n))
  return { strict: false, disable }
}
