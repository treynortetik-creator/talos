// The fake query's hung MCP server (hungMcp): it hangs the way the CLI does on a resume, and only then.
import { describe, expect, it } from 'vitest'
import { fakeSdkQuery } from '../src/index.ts'

const FILE = '/h/mcp.json'
const text = (names: string[]) =>
  JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: 'x' }])) })
const start = (o: { names: string[]; hung: string[]; env?: Record<string, string>; file?: string | null }) => {
  const sdk = fakeSdkQuery({ hungMcp: o.hung, readMcpFile: () => (o.file === undefined ? text(o.names) : o.file) })
  return sdk.queryFn({ prompt: undefined, options: { env: o.env ?? {}, extraArgs: { 'mcp-config': FILE } } })
}
const answers = async (c: ReturnType<typeof start>) =>
  Promise.race([c.initializationResult().then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 30))])

describe('hungMcp', () => {
  it('never answers when the blocking connect is on and the file names a hung server', async () => {
    const c = start({ names: ['talos-app', 'bad'], hung: ['bad'], env: { MCP_CONNECTION_NONBLOCKING: '0' } })
    expect(c.mcpServersInFile).toEqual(['talos-app', 'bad'])
    expect(await answers(c)).toBe(false)
  })

  it('answers when the file no longer names it (the talos-only file)', async () => {
    const c = start({ names: ['talos-app'], hung: ['bad'], env: { MCP_CONNECTION_NONBLOCKING: '0' } })
    expect(await answers(c)).toBe(true)
  })

  it('answers on a start that does not wait for its servers', async () => {
    expect(await answers(start({ names: ['talos-app', 'bad'], hung: ['bad'] }))).toBe(true)
    expect(
      await answers(start({ names: ['talos-app', 'bad'], hung: ['bad'], env: { MCP_CONNECTION_NONBLOCKING: '1' } })),
    ).toBe(true)
  })

  it('reads names only, and an unreadable file names nothing', async () => {
    const c = start({ names: [], hung: ['bad'], env: { MCP_CONNECTION_NONBLOCKING: '0' }, file: null })
    expect(c.mcpServersInFile).toBeNull()
    expect(await answers(c)).toBe(true)
    const named = start({ names: ['bad'], hung: ['bad'] })
    expect(JSON.stringify(named.mcpServersInFile)).not.toContain('command')
  })
})
