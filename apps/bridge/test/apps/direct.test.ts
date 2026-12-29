import { afterEach, describe, expect, it } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import type { CatalogServerT } from '../../src/apps/catalog.ts'
import {
  type DirectConfigT,
  type DirectConnector,
  DirectManifestChanged,
  DirectPool,
  type DirectSession,
  type DirectTool,
} from '../../src/apps/direct.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { nullLogger } from '../../src/log.ts'
import { approvedFixture, memSecrets, tmp } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const HTTP = { type: 'http' as const, config_fingerprint: 'a'.repeat(64), auth: 'static' as const }
class Script implements DirectConnector {
  calls: number[] = []
  connections = 0
  onList?: (n: number) => void
  tools: DirectTool[] = [
    {
      name: 'peek',
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { ui: { resourceUri: 'ui://probe/view.html', visibility: ['app'] } },
    },
    {
      name: 'read_note',
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { ui: { resourceUri: 'ui://probe/view.html', visibility: ['model', 'app'] } },
    },
  ]
  async connect(): Promise<DirectSession> {
    const n = ++this.connections
    return {
      listTools: async () => {
        this.onList?.(n)
        return this.tools
      },
      callTool: async () => {
        this.calls.push(n)
        return { content: [] }
      },
      close: async () => {},
      onClose: () => {},
    }
  }
}
async function setup(connector: Script) {
  const fx = await approvedFixture(tmp(), {
    direct: HTTP,
    ownerDirect: true,
    tools: connector.tools.map((t) => ({
      name: t.name,
      resource_uri: 'ui://probe/view.html',
      visibility: t.name === 'peek' ? ['app'] : ['model', 'app'],
      read_only: true,
      destructive: false,
      open_world: true,
    })),
  })
  const server = fx.cat.servers[0] as CatalogServerT
  const { secrets } = memSecrets()
  await secrets.saveConfig(serverIdOf(server.server, server.source), CFG)
  const pool = new DirectPool({ connector, secrets, clock: fakeClock(), log: nullLogger })
  cleanups.push(() => pool.closeAll())
  return { pool, server }
}
const CFG: DirectConfigT = { type: 'http', url: 'https://mcp.example.com/mcp' }
describe('the manifest and the call-time label check', () => {
  it("every direct call re-lists and refuses when an app-only tool's labels moved", async () => {
    const script = new Script()
    const { pool, server } = await setup(script)
    await expect(pool.callTool(server, 'peek', {})).resolves.toBeDefined()
    script.tools = [
      { ...(script.tools[0] as DirectTool), annotations: { readOnlyHint: false } },
      script.tools[1] as DirectTool,
    ]
    await expect(pool.callTool(server, 'peek', {})).rejects.toBeInstanceOf(DirectManifestChanged)
  })
  it('a refresh between the label list and the call: the new connection is listed before it is called', async () => {
    for (const relabelled of [false, true]) {
      const c = new Script()
      const { pool, server } = await setup(c)
      const lists: number[] = []
      c.onList = (n) => {
        lists.push(n)
        if (lists.length === 1)
          queueMicrotask(() => {
            if (relabelled) c.tools = c.tools.map((t) => ({ ...t, annotations: {} }))
            pool.refresh()
          })
      }
      const call = pool.callTool(server, 'peek', {}).then(
        () => 'ran',
        (e) => e,
      )
      if (relabelled) expect(await call).toBeInstanceOf(DirectManifestChanged)
      else expect(await call).toBe('ran')
      expect(lists).toEqual([1, 2])
      expect(c.calls).toEqual(relabelled ? [] : [2])
    }
  })
})
