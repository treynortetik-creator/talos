import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { fakeClock } from '@talos-app/testkit'
import type { CatalogServerT } from '../../src/apps/catalog.ts'
import {
  DIRECT_CAPABILITIES,
  DirectAuthError,
  type DirectConfigT,
  type DirectConnector,
  DirectManifestChanged,
  DirectNotRunnable,
  DirectPool,
  type DirectSession,
  DirectTimeoutError,
  type DirectTool,
  DirectUnavailableError,
  LABEL_CHECK_TIMEOUT_MS,
  LIST_CACHE_MS,
  mapDirectError,
  realDirectConnector,
} from '../../src/apps/direct.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { nullLogger } from '../../src/log.ts'
import { approvedFixture, memSecrets, probeHttp, tmp } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const HTTP = { type: 'http' as const, config_fingerprint: 'a'.repeat(64), auth: 'static' as const }
// the catalog's view of the probe's app-only tool, as the real probe serves it (no annotations: asks each time)
const REAL_TOOLS = [
  {
    name: 'app_only_refresh',
    resource_uri: 'ui://probe/view.html',
    visibility: ['app'] as Array<'app'>,
    read_only: false,
    destructive: true,
    open_world: true,
  },
  {
    name: 'read_note',
    resource_uri: 'ui://probe/view.html',
    visibility: ['model', 'app'] as Array<'model' | 'app'>,
    read_only: true,
    destructive: false,
    open_world: true,
  },
]
async function serverOf(opts: Parameters<typeof approvedFixture>[1] = {}): Promise<CatalogServerT> {
  const fx = await approvedFixture(tmp(), { direct: HTTP, ownerDirect: true, tools: REAL_TOOLS, ...opts })
  return fx.cat.servers[0] as CatalogServerT
}

async function poolWith(
  server: CatalogServerT,
  cfg: DirectConfigT | undefined,
  connector: DirectConnector = realDirectConnector,
) {
  const { secrets, kc } = memSecrets()
  if (cfg) await secrets.saveConfig(serverIdOf(server.server, server.source), cfg)
  const clock = fakeClock()
  const pool = new DirectPool({ connector, secrets, clock, log: nullLogger })
  cleanups.push(() => pool.closeAll())
  return { pool, clock, kc, secrets }
}

describe('against the real probe over HTTP (real MCP SDK client, real peer output)', () => {
  it("connects lazily, mirrors Claude Code's capabilities (no UI extension), lists tools in catalog shape, calls an app-only tool", async () => {
    const dir = tmp()
    const log = join(dir, 'probe.jsonl')
    const probe = await probeHttp({ PROBE_LOG: log })
    cleanups.push(() => void probe.kill())
    const server = await serverOf({})
    const { pool } = await poolWith(server, { type: 'http', url: probe.url })
    expect(pool.openCount).toBe(0) // lazy: nothing connected yet
    const tools = await pool.tools(server)
    expect(pool.openCount).toBe(1)
    const refresh = tools.find((t) => t.name === 'app_only_refresh')
    expect(refresh).toMatchObject({
      visibility: ['app'],
      resource_uri: 'ui://probe/view.html',
      read_only: false,
      destructive: true,
    })
    expect(tools.find((t) => t.name === 'read_note')).toMatchObject({ read_only: true, destructive: false })
    const res = await pool.callTool(server, 'app_only_refresh', {})
    expect(res.structuredContent).toEqual({ tool: 'app_only_refresh', ok: true })
    const init = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((l) => l.event === 'initialize')
    expect(init.clientInfo.name).toBe('talos-app')
    expect(init.capabilities.extensions['io.modelcontextprotocol/ui']).toBeUndefined()
    expect(init.capabilities.extensions).toEqual(DIRECT_CAPABILITIES.extensions)
  })
  it('a static bearer header from the stored config is sent; a wrong one is direct_auth; a missing item is direct_auth', async () => {
    const probe = await probeHttp({ PROBE_BEARER: 'good-token-1234' })
    cleanups.push(() => void probe.kill())
    const server = await serverOf({})
    const ok = await poolWith(server, {
      type: 'http',
      url: probe.url,
      headers: { Authorization: 'Bearer good-token-1234' },
    })
    expect((await ok.pool.tools(server)).length).toBeGreaterThan(3)
    const bad = await poolWith(server, { type: 'http', url: probe.url, headers: { Authorization: 'Bearer nope' } })
    await expect(bad.pool.tools(server)).rejects.toBeInstanceOf(DirectAuthError)
    const none = await poolWith(server, { type: 'http', url: probe.url })
    await expect(none.pool.tools(server)).rejects.toBeInstanceOf(DirectAuthError)
    const missing = await poolWith(server, undefined)
    await expect(missing.pool.tools(server)).rejects.toBeInstanceOf(DirectAuthError)
    const locked = await poolWith(server, { type: 'http', url: probe.url })
    locked.kc.failWith = new Error('locked')
    await expect(locked.pool.tools(server)).rejects.toBeInstanceOf(DirectAuthError)
  })
  it('the probe dies under a call: direct_unavailable, and the next call reconnects once it is back', async () => {
    const first = await probeHttp()
    const server = await serverOf({})
    const { pool } = await poolWith(server, { type: 'http', url: first.url })
    await pool.callTool(server, 'app_only_refresh', {})
    first.kill()
    await new Promise((r) => setTimeout(r, 100))
    await expect(pool.callTool(server, 'app_only_refresh', {})).rejects.toBeInstanceOf(DirectUnavailableError)
    expect(pool.openCount).toBe(0)
    const second = await (async () => {
      // same port, new process
      const { spawn } = await import('node:child_process')
      const { PROBE } = await import('./helpers.ts')
      const child = spawn(process.execPath, [PROBE, '--http', String(first.port)], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      cleanups.push(() => void child.kill('SIGKILL'))
      await new Promise<void>((resolve) =>
        child.stdout.on('data', (d) => /PROBE_LISTENING/.test(String(d)) && resolve()),
      )
    })()
    void second
    const r = await pool.callTool(server, 'app_only_refresh', {})
    expect(r.structuredContent).toEqual({ tool: 'app_only_refresh', ok: true })
  })
})

// ---- a scripted connector for the rest -------------------------------------------------------------------------------

class Script implements DirectConnector {
  connects = 0
  closes = 0
  listCalls = 0
  toolCalls = 0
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
  hangList = false
  failConnect: Error | undefined
  callError: Error | undefined
  closeHandlers: Array<() => void> = []
  async connect(_c: DirectConfigT): Promise<DirectSession> {
    if (this.failConnect) throw this.failConnect
    this.connects++
    return {
      listTools: async () => {
        this.listCalls++
        if (this.hangList) await new Promise(() => {})
        return this.tools
      },
      callTool: async () => {
        this.toolCalls++
        if (this.callError) throw this.callError
        return { content: [{ type: 'text', text: 'ok' }] }
      },
      close: async () => {
        this.closes++
      },
      onClose: (cb) => {
        this.closeHandlers.push(cb)
      },
    }
  }
}
const CFG: DirectConfigT = { type: 'http', url: 'https://mcp.example.com/mcp' }
const peekServer = (over: Parameters<typeof approvedFixture>[1] = {}) =>
  serverOf({
    tools: [
      {
        name: 'peek',
        resource_uri: 'ui://probe/view.html',
        visibility: ['app'],
        read_only: true,
        destructive: false,
        open_world: true,
      },
      {
        name: 'read_note',
        resource_uri: 'ui://probe/view.html',
        visibility: ['model', 'app'],
        read_only: true,
        destructive: false,
        open_world: true,
      },
    ],
    ...over,
  })

describe('the manifest and the call-time label check', () => {
  it("every direct call re-lists and refuses when an app-only tool's labels moved (either direction)", async () => {
    const script = new Script()
    const server = await peekServer()
    const { pool } = await poolWith(server, CFG, script)
    await expect(pool.callTool(server, 'peek', {})).resolves.toBeDefined()
    script.tools = [
      { ...(script.tools[0] as DirectTool), annotations: { readOnlyHint: false } },
      script.tools[1] as DirectTool,
    ]
    await expect(pool.callTool(server, 'peek', {})).rejects.toBeInstanceOf(DirectManifestChanged)
    script.tools = [
      {
        ...(script.tools[0] as DirectTool),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      script.tools[1] as DirectTool,
    ]
    await expect(pool.callTool(server, 'peek', {})).rejects.toBeInstanceOf(DirectManifestChanged)
    script.tools = [script.tools[1] as DirectTool]
    await expect(pool.callTool(server, 'peek', {})).rejects.toBeInstanceOf(DirectManifestChanged)
  })
  it('the label check always lists fresh (a relabel after the last check is seen); plain tools() keeps its 60 s cache', async () => {
    const script = new Script()
    const server = await peekServer()
    const read = server.tools.find((t) => t.name === 'read_note') as never
    const { pool, clock } = await poolWith(server, CFG, script)
    await pool.labelCheck(server, read)
    await pool.labelCheck(server, read)
    expect(script.listCalls).toBe(2)
    await pool.tools(server)
    await pool.tools(server)
    expect(script.listCalls).toBe(2) // served from the fresh list the last check stored
    clock.advance(LIST_CACHE_MS + 1)
    await pool.tools(server)
    expect(script.listCalls).toBe(3)
    script.tools = script.tools.map((t) =>
      t.name === 'read_note' ? { ...t, annotations: { readOnlyHint: true, destructiveHint: true } } : t,
    )
    expect(await pool.labelCheck(server, read)).toBe('changed') // inside the cache window, still seen
  })
  it('the guard runs after the list and right before the call; a false guard means no server call', async () => {
    const script = new Script()
    const server = await peekServer()
    const h = await poolWith(server, CFG, script)
    let asked = 0
    await expect(
      h.pool.callTool(server, 'peek', {}, () => {
        asked++
        return false
      }),
    ).rejects.toBeInstanceOf(DirectNotRunnable)
    expect(asked).toBe(1)
    expect(script.toolCalls).toBe(0)
    await h.pool.callTool(server, 'peek', {}, () => true)
    expect(script.toolCalls).toBe(1)
  })
  it('a check that cannot finish fails (a card), whether the server hangs for 10 s or the Keychain is locked', async () => {
    const script = new Script()
    const server = await peekServer()
    const read = server.tools.find((t) => t.name === 'read_note') as never
    const hung = await poolWith(server, CFG, script)
    await hung.pool.labelCheck(server, read) // connect while it answers
    script.hangList = true
    hung.clock.advance(LIST_CACHE_MS + 1)
    const p = hung.pool.labelCheck(server, read)
    await new Promise((r) => setTimeout(r, 5))
    hung.clock.advance(LABEL_CHECK_TIMEOUT_MS + 1)
    expect(await p).toBe('failed')
    const locked = await poolWith(server, CFG, new Script())
    locked.kc.failWith = new Error('locked')
    expect(await locked.pool.labelCheck(server, read)).toBe('failed')
    const down = new Script()
    down.failConnect = new DirectUnavailableError('down')
    const d = await poolWith(server, CFG, down)
    expect(await d.pool.labelCheck(server, read)).toBe('failed')
  })
})

describe('tools as the catalog stores them (toCatalogTool)', () => {
  it('errors from the SDK map to the right failure: sign-in, timeout, anything else is unavailable', () => {
    expect(mapDirectError(new UnauthorizedError())).toBeInstanceOf(DirectAuthError)
    expect(mapDirectError(new McpError(ErrorCode.RequestTimeout, 'x'))).toBeInstanceOf(DirectTimeoutError)
    expect(mapDirectError(Object.assign(new Error('x'), { code: 401 }))).toBeInstanceOf(DirectAuthError)
    expect(mapDirectError(Object.assign(new Error('x'), { code: 403 }))).toBeInstanceOf(DirectAuthError)
    expect(mapDirectError(new Error('ECONNREFUSED'))).toBeInstanceOf(DirectUnavailableError)
    expect(mapDirectError(new McpError(ErrorCode.InternalError, 'x'))).toBeInstanceOf(DirectUnavailableError)
  })
})

describe('refresh: a scan, a sign-in or a sign-out changed what the open connections were made with', () => {
  /** Records what each connection was opened with; calls named `peek` wait for `gate` when it is set. */
  class Recorder implements DirectConnector {
    script = new Script()
    opened: DirectConfigT[] = []
    calls: number[] = []
    live = 0
    gate: Promise<void> | undefined
    beforeConnect: (() => Promise<void>) | undefined
    onList: ((conn: number) => void) | undefined
    async connect(cfg: DirectConfigT): Promise<DirectSession> {
      const n = this.opened.push(cfg)
      await this.beforeConnect?.()
      const s = await this.script.connect(cfg)
      this.live++
      return {
        ...s,
        listTools: async () => {
          this.onList?.(n)
          return s.listTools()
        },
        callTool: async (...a) => {
          this.calls.push(n)
          if (this.gate) await this.gate
          return s.callTool(...a)
        },
        close: async () => {
          this.live--
          await s.close()
        },
      }
    }
  }
  const withToken = (t: string): DirectConfigT => ({ ...CFG, headers: { Authorization: t } })

  it('the next call connects again with the new headers; the idle old connection closes', async () => {
    const c = new Recorder()
    const server = await peekServer()
    const { pool, secrets } = await poolWith(server, withToken('old'), c)
    await pool.callTool(server, 'peek', {})
    await secrets.saveConfig(serverIdOf(server.server, server.source), withToken('new'))
    pool.refresh()
    await pool.callTool(server, 'peek', {})
    expect(c.opened.map((o) => o.headers?.Authorization)).toEqual(['old', 'new'])
    expect([c.calls, c.live, pool.openCount]).toEqual([[1, 2], 1, 1])
  })
  it('one that lands while the settings are being read: nothing is ever sent with the old ones', async () => {
    const c = new Recorder()
    const server = await peekServer()
    const { pool, secrets, kc } = await poolWith(server, withToken('old'), c)
    const id = serverIdOf(server.server, server.source)
    const read = kc.read.bind(kc)
    let once = true
    kc.read = async (account) => {
      const v = await read(account)
      if (once) {
        once = false
        await secrets.saveConfig(id, withToken('new'))
        pool.refresh()
      }
      return v
    }
    await pool.callTool(server, 'peek', {})
    expect(c.opened.map((o) => o.headers?.Authorization)).toEqual(['new'])
  })
  it('one that lands between the label list and the call: the new connection is listed before it is called', async () => {
    for (const relabelled of [false, true]) {
      const c = new Recorder()
      const server = await peekServer()
      const { pool } = await poolWith(server, CFG, c)
      const lists: number[] = []
      c.onList = (n) => {
        lists.push(n)
        if (lists.length === 1)
          queueMicrotask(() => {
            if (relabelled) c.script.tools = c.script.tools.map((t) => ({ ...t, annotations: {} }))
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
  it('one noticed by the guard right before the call: nothing is sent on the old connection', async () => {
    const c = new Recorder()
    const server = await peekServer()
    const { pool } = await poolWith(server, CFG, c)
    let asked = 0
    await pool.callTool(server, 'peek', {}, () => {
      if (++asked === 1) pool.refresh()
      return true
    })
    expect([asked, c.calls, c.live]).toEqual([2, [2], 1])
  })
})
