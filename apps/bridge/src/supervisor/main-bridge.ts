// The supervisor owns the installed stdio bridge. Each SDK query gets its own MCP connection to the same
// tools, so closing a query leaves the signed phone connection and the bridge's inbox alive.
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { processStartTime } from '../proc-identity.ts'
import { REPO_DIR, resolveVersion } from '../version.ts'
import { holdsLock } from './lock.ts'

export class MainBridge {
  private live?: { client: Client; transport: StdioClientTransport; launch: string; start: string | null }
  private session?: AbortController

  constructor(
    private readonly build = () => resolveVersion(REPO_DIR).commit,
    private readonly startOf = processStartTime,
  ) {}

  owns(pid: number) {
    const live = this.live
    return !!live?.start && live.transport.pid === pid && this.startOf(pid) === live.start
  }

  endSession() {
    this.session?.abort()
    this.session = undefined
  }

  async close() {
    this.endSession()
    const live = this.live
    this.live = undefined
    await live?.client.close()
  }

  async attach(options: Options, home: string) {
    const entry = options.mcpServers?.['talos-app']
    // An explicit MCP file carries the owner's launch policy. It stays with the SDK.
    if (!entry || !('command' in entry) || !holdsLock(home)) return this.close()
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(options.env ?? {})) if (value !== undefined) env[key] = value
    const params = {
      command: entry.command,
      args: [...(entry.args ?? []), '--supervisor-host'],
      env: { ...env, ...entry.env },
      cwd: options.cwd,
    }
    const build = this.build()
    const launch = JSON.stringify([params, build])
    if (!build || !this.live?.transport.pid || this.live.launch !== launch) {
      await this.close()
      const client = new Client({ name: 'talos-supervisor', version: '1' })
      const transport = new StdioClientTransport(params)
      this.live = { client, transport, launch, start: null }
      try {
        await client.connect(transport)
        this.live.start = transport.pid === null ? null : this.startOf(transport.pid)
        if (!this.live.start) throw new Error('The supervisor could not verify the bridge process.')
      } catch (error) {
        await this.close()
        throw error
      }
    }
    const { client } = this.live
    this.endSession()
    const session = new AbortController()
    this.session = session
    const instructions = client.getInstructions()
    const instance = new McpServer(client.getServerVersion() ?? { name: 'talos-app', version: '1' }, {
      capabilities: { tools: {} },
      ...(instructions ? { instructions } : {}),
    })
    instance.server.setRequestHandler(ListToolsRequestSchema, (req, extra) =>
      client.listTools(req.params, { signal: AbortSignal.any([session.signal, extra.signal]) }),
    )
    instance.server.setRequestHandler(CallToolRequestSchema, (req, extra) => {
      session.signal.throwIfAborted()
      const token = req.params._meta?.progressToken
      return client.callTool(req.params, undefined, {
        signal: AbortSignal.any([session.signal, extra.signal]),
        timeout: 2_147_483_647, // caller cancellation and the query lifetime bound the call
        ...(token === undefined
          ? {}
          : {
              onprogress: (p) => {
                void extra
                  .sendNotification({ method: 'notifications/progress', params: { ...p, progressToken: token } })
                  .catch(() => {})
              },
            }),
      })
    })
    options.mcpServers = { ...options.mcpServers, 'talos-app': { type: 'sdk', name: 'talos-app', instance } }
  }
}
