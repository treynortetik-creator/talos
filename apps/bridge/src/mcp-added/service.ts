// The app's side of "Add a tool": one signed `mcp_added.request` answered by `mcp_added.result` (frames in packages/protocol/src/mcp-added.ts).
// Requests run one after another on the bridge's read queue, so a read-change-write of the list never overlaps another. The owner's
// signature was checked before a request gets here (inbound-reads.ts); this class only does the work. Nothing it logs holds a value.
import type { McpAddedCandidateT, McpAddedRowT } from '@talos-app/protocol'
import { MCP_ADDED_WORDING, type McpAddedRequestFrame } from '@talos-app/protocol'
import type { z } from 'zod'
import type { BridgeContext } from '../context.ts'
import { claudeSetupCandidates, importFromClaude } from './import.ts'
import { addedMcpRows, addMcpServer, readAddedMcp, removeMcpServer } from './store.ts'

export type McpAddedBody = {
  ok: boolean
  servers: McpAddedRowT[]
  candidates?: McpAddedCandidateT[]
  left_out?: number
  error?: string
}

export type McpAddedDeps = {
  home: string
  env: Record<string, string | undefined>
  /** Claude's home folder (a test's temp one). Absent: the real one. */
  userHome?: string
  /** One line for the bridge's log: a tool's name only. */
  log: (line: string, fields?: Record<string, string>) => void
}

type Request = z.infer<typeof McpAddedRequestFrame>

export class McpAdded {
  readonly available = true
  constructor(private readonly d: McpAddedDeps) {}

  private body(extra: Partial<McpAddedBody> = {}): McpAddedBody {
    const cur = readAddedMcp(this.d.home)
    return {
      ok: !cur.unreadable && !extra.error,
      servers: addedMcpRows(cur.servers),
      ...(cur.unreadable && !extra.error ? { error: MCP_ADDED_WORDING.unreadable } : {}),
      ...extra,
    }
  }

  handle(f: Pick<Request, 'op' | 'server' | 'name' | 'values' | 'client_secret'>): McpAddedBody {
    switch (f.op) {
      case 'list':
        return this.body()
      case 'candidates': {
        const cur = readAddedMcp(this.d.home)
        const r = claudeSetupCandidates({
          env: this.d.env,
          ...(this.d.userHome ? { userHome: this.d.userHome } : {}),
          added: new Set(cur.servers.map((s) => s.name)),
        })
        if (!r.ok) return this.body({ error: r.error })
        return this.body({ candidates: r.candidates, left_out: r.leftOut })
      }
      case 'add': {
        if (!f.server) return this.body({ error: MCP_ADDED_WORDING.invalid })
        const r = addMcpServer(this.d.home, f.server)
        if (!r.ok) return this.body({ error: r.error })
        this.d.log('mcp_added.add', { name: f.server.name, type: f.server.type })
        return this.body()
      }
      case 'import': {
        // only the name arrives: the address, the arguments and the references are read again from Claude's own file, here
        const got = importFromClaude({
          env: this.d.env,
          ...(this.d.userHome ? { userHome: this.d.userHome } : {}),
          name: f.name,
          values: f.values,
          clientSecret: f.client_secret,
        })
        if (!got.ok) return this.body({ error: got.error })
        const r = addMcpServer(this.d.home, got.server)
        if (!r.ok) return this.body({ error: r.error })
        this.d.log('mcp_added.import', { name: got.server.name, type: got.server.type })
        return this.body()
      }
      case 'remove': {
        const r = f.name ? removeMcpServer(this.d.home, f.name) : { ok: false as const, error: MCP_ADDED_WORDING.gone }
        if (!r.ok) return this.body({ error: r.error })
        this.d.log('mcp_added.remove', { name: f.name ?? '' })
        return this.body()
      }
    }
  }
}

/** The live wiring: the Talos folder, the real environment (a test's own through `over`), and the bridge's log. */
export function mcpAddedFor(ctx: BridgeContext, over: Partial<McpAddedDeps> = {}): McpAdded {
  return new McpAdded({
    home: ctx.env.home,
    env: process.env,
    log: (line, fields) => ctx.log.info(line, fields),
    ...over,
  })
}
