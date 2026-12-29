import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { readCatalog, writeCatalog } from '../../src/apps/catalog.ts'
import type { DirectConnector, DirectSession, DirectTool } from '../../src/apps/direct.ts'
import { type ServerSecrets, serverIdOf } from '../../src/apps/keychain.ts'
import { appPaths } from '../../src/apps/paths.ts'
import { type RawContent, type RawServer, runScan, type ScanDeps, ScanStop } from '../../src/apps/scan.ts'
import {
  httpConfig,
  type MemoryKeychain,
  memSecrets,
  readProbe,
  ScriptedSource,
  scriptedIO,
  stdioConfig,
  tmp,
} from './helpers.ts'

const URI = 'ui://probe/view.html'
const fakeHome = tmp('empty-home-')
const realHome = process.env.HOME
beforeAll(() => {
  process.env.HOME = fakeHome
})
afterAll(() => {
  process.env.HOME = realHome
})

class SpyConnector implements DirectConnector {
  connects: unknown[] = []
  constructor(
    private readonly tools: DirectTool[] = [],
    private readonly failure?: Error,
  ) {}
  async connect(cfg: unknown): Promise<DirectSession> {
    this.connects.push(cfg)
    if (this.failure) throw this.failure
    const tools = this.tools
    return {
      listTools: async () => tools,
      callTool: async () => ({ content: [] }),
      close: async () => {},
      onClose: () => {},
    }
  }
}

const mcpTools = (r: Awaited<ReturnType<typeof readProbe>>): DirectTool[] =>
  // the raw MCP view of the same tools: hints in MCP names (what a direct connection sees)
  r.tools.map((t) => ({
    name: t.name,
    _meta: t._meta,
    annotations: t.annotations
      ? {
          readOnlyHint: (t.annotations as { readOnly?: boolean }).readOnly,
          destructiveHint: (t.annotations as { destructive?: boolean }).destructive === true,
        }
      : undefined,
  }))

async function mk(opts: {
  env?: Record<string, string>
  server?: Partial<RawServer>
  answers?: Parameters<typeof scriptedIO>[0]
  contents?: RawContent[]
  home?: string
  connector?: DirectConnector
  relayUrl?: string
  secrets?: { kc: MemoryKeychain; secrets: ServerSecrets }
  extraServers?: RawServer[]
}) {
  const probe = await readProbe(opts.env ?? {})
  const home = opts.home ?? tmp('home-')
  const agentDir = tmp('agent-')
  const server: RawServer = {
    name: 'probe',
    status: 'connected',
    source: 'local',
    config: stdioConfig(),
    tools: probe.tools as never,
    ...opts.server,
  }
  const src = new ScriptedSource('2.1.312', [server, ...(opts.extraServers ?? [])], {
    [`probe:${URI}`]: opts.contents ?? probe.contents,
  })
  const sec = opts.secrets ?? memSecrets()
  const t = scriptedIO(opts.answers)
  const connector = opts.connector ?? new SpyConnector([], new Error('a stdio server must never be connected to'))
  let clock = Date.parse('2026-10-30T12:00:00Z')
  const deps: ScanDeps = {
    paths: appPaths(home),
    source: src,
    io: t.io,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    secrets: sec.secrets,
    connector,
    relayUrl: opts.relayUrl ?? 'https://relay.example.com',
    agentDir,
    bridgeDir: '/repo/apps/bridge',
    liveVersion: undefined,
    check: false,
    agentNames: ['Ada'],
  }
  return { deps, src, t, home, agentDir, sec, connector, probe, run: () => runScan(deps), P: appPaths(home) }
}

const allFiles = (dir: string): string[] => {
  const out: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(p)
    }
  }
  walk(dir)
  return out
}

describe('approval and the catalog', () => {
  it('without a y the app is declined: no hooks, no pinned file, nothing runs', async () => {
    const m = await mk({ answers: { ask: [false] } })
    const r = await m.run()
    const res = r.catalog?.servers[0]?.resources[0]
    expect(res?.state).toBe('declined')
    expect(existsSync(join(m.agentDir, '.claude', 'settings.local.json'))).toBe(false)
    expect(readdirSync(m.P.resources)).toEqual([])
  })
  it('approval pins private HTML and installs a blocking hook', async () => {
    const m = await mk({ answers: { ask: [true], text: ['Notes board', 'ask'] } })
    const r = await m.run()
    const c = r.catalog
    const s = c?.servers[0]
    const res = s?.resources[0]
    expect(res?.state).toBe('approved')
    expect(res?.owner).toEqual({ label: 'Notes board', show: 'ask', direct: false })
    expect(readCatalog(m.P).ok).toBe(true)
    const pinned = join(m.P.resources, `${res?.html_sha256}.html`)
    expect(statSync(pinned).mode & 0o777).toBe(0o600)
    expect(statSync(m.P.catalog).mode & 0o777).toBe(0o600)
    const settings = JSON.parse(readFileSync(join(m.agentDir, '.claude', 'settings.local.json'), 'utf8'))
    expect(settings.hooks.PreToolUse[0].matcher).toBe('^mcp__probe__.*')
    expect(settings.hooks.PreToolUse[0].hooks[0].onFailure).toBe('block')
  })
  it('declining a relabelled tool cancels the earlier approval', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const drift = await mk({
      home: first.home,
      secrets: first.sec,
      env: { PROBE_GEN: '1', PROBE_DRIFT: 'annotations' },
      answers: { ask: [false] },
    })
    const r = await drift.run()
    expect(r.catalog?.servers[0]?.resources[0]?.state).toBe('declined')
  })
  it('refuses a label that could pass for Talos UI', async () => {
    const m = await mk({ answers: { ask: [true], text: ['Talos approve', 'Notes board', 'ask'] } })
    const r = await m.run()

    expect(r.catalog?.servers[0]?.resources[0]?.owner.label).toBe('Notes board')
  })
})

it('a page cannot contact the relay through a wildcard', async () => {
  const contents = [
    {
      uri: URI,
      mimeType: 'text/html;profile=mcp-app',
      text: '<p>x</p>',
      _meta: { ui: { csp: { connectDomains: ['https://*.example.com'] } } },
    },
  ]
  const m = await mk({ contents, answers: { ask: [true] } })
  expect((await m.run()).catalog?.servers[0]?.resources[0]?.state).toBe('refused')
  expect(existsSync(join(m.agentDir, '.claude', 'settings.local.json'))).toBe(false)
})

describe('direct connections and secrets', () => {
  const PLANT = 'Bearer plant-7f3a91c2d4e5'
  const httpServer = (headers: Record<string, string> = { Authorization: PLANT, 'X-Static': 'static-value-9981' }) => ({
    config: httpConfig('https://mcp.example.com/mcp', headers),
  })

  it('http: one verification connect, config only in the Keychain, planted header values nowhere else', async () => {
    const probe = await readProbe()
    const spy = new SpyConnector(mcpTools(probe))
    const m = await mk({ server: httpServer(), connector: spy, answers: { ask: [true] } })
    const r = await m.run()

    expect((spy.connects[0] as { headers: Record<string, string> }).headers.Authorization).toBe(PLANT)
    const s = r.catalog?.servers[0]
    expect(s?.direct).toMatchObject({ type: 'http', auth: 'static' })
    expect(s?.resources[0]?.owner.direct).toBe(true)
    const id = serverIdOf('probe', 'local')
    const cfg = await m.sec.secrets.loadConfig(id)
    expect(cfg).toEqual({
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: PLANT, 'X-Static': 'static-value-9981' },
    })
    // nothing token-like in output, the catalog, the scan log, any file under home or the agent dir
    for (const plant of [PLANT, 'plant-7f3a91c2d4e5', 'static-value-9981']) {
      expect(m.t.text()).not.toContain(plant)
      for (const f of [...allFiles(m.home), ...allFiles(m.agentDir)])
        expect({ f, has: readFileSync(f, 'utf8').includes(plant) }).toEqual({ f, has: false })
      expect(JSON.stringify(r)).not.toContain(plant)
    }
    // the deny entries are written for a server with a Keychain copy
    const settings = JSON.parse(readFileSync(join(m.agentDir, '.claude', 'settings.local.json'), 'utf8'))
    expect(settings.permissions.deny).toContain('Bash(security find-generic-password:*)')
  })
  it('a verification connect that fails with the header in its message does not leak it', async () => {
    const spy = new SpyConnector([], new Error(`connect failed with ${PLANT}`))
    const m = await mk({ server: httpServer(), connector: spy, answers: { ask: [true] } })
    await m.run()
    expect(m.t.text()).not.toContain('plant-7f3a91c2d4e5')
  })
  it("Claude Code and the server disagreeing on a tool's labels makes it ask each time, before running", async () => {
    const probe = await readProbe()
    // the server (direct) calls show_widget read-only; Claude Code's view of it has no annotations
    const direct = mcpTools(probe).map((t) =>
      t.name === 'show_widget' ? { ...t, annotations: { readOnlyHint: true, destructiveHint: false } } : t,
    )
    const m = await mk({ server: httpServer({}), connector: new SpyConnector(direct), answers: { ask: [true] } })
    const r = await m.run()
    expect(r.catalog?.servers[0]?.ask_each_time).toEqual(['show_widget'])
    // the catalog takes the direct (raw) triple
    expect(r.catalog?.servers[0]?.tools.find((t) => t.name === 'show_widget')?.read_only).toBe(true)
  })
})

it('repairs damaged approved bytes and preserves the catalog when repair fails', async () => {
  const first = await mk({ answers: { ask: [true] } })
  const res = (await first.run()).catalog!.servers[0]!.resources[0]!
  const pin = join(first.P.resources, `${res.html_sha256}.html`)
  const before = readFileSync(first.P.catalog, 'utf8')
  const expected = readFileSync(pin)
  unlinkSync(pin)
  mkdirSync(pin)
  const again = await mk({ home: first.home, secrets: first.sec })
  await expect(again.run()).rejects.toThrow()
  expect(readFileSync(first.P.catalog, 'utf8')).toBe(before)
  rmdirSync(pin)
  writeFileSync(pin, 'partial')
  expect((await again.run()).approved).toBe(1)
  expect(readFileSync(pin)).toEqual(expected)
})

it('refuses replies with a missing or ambiguous requested document before approval', async () => {
  const target = { uri: URI, mimeType: 'text/html;profile=mcp-app', text: '<p>Board</p>' }
  for (const contents of [[{ ...target, uri: 'ui://probe/other.html' }], [target, target]]) {
    const scan = await mk({ contents })
    expect((await scan.run()).refused).toBe(1)
    expect(scan.t.asked).toEqual([])
    expect(readdirSync(scan.P.resources)).toEqual([])
  }
})

describe('a decision made elsewhere while a scan is open', () => {
  type Mk = Awaited<ReturnType<typeof mk>>
  const catalogOf = (home: string) => {
    const c = readCatalog(appPaths(home))
    if (!c.ok || !c.catalog) throw new Error('no catalog')
    return c.catalog
  }
  const drop = (home: string, server = 'probe') => {
    const c = structuredClone(catalogOf(home))
    c.rev += 1
    c.servers = c.servers.filter((s) => s.server !== server)
    writeCatalog(appPaths(home), c)
  }
  const states = (home: string) =>
    Object.fromEntries(catalogOf(home).servers.map((s) => [s.server, s.resources.map((r) => r.state)]))
  const other = (first: Mk): RawServer => ({
    name: 'other',
    status: 'connected',
    source: 'local',
    config: stdioConfig(),
    tools: first.probe.tools as never,
  })
  const approved = async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    return first
  }
  /** A second scan over `first`'s home that also finds a new app `other`; the unchanged or changed `probe` comes first. */
  const rescan = async (first: Mk) => {
    const next = await mk({
      home: first.home,
      secrets: first.sec,
      extraServers: [other(first)],
    })
    next.src.contents[`other:${URI}`] = first.probe.contents
    return next
  }
  /** Answers y to every approval, running `at[n]` while the n-th approval prompt is open. */
  const during = (m: Mk, at: Record<number, () => unknown>) => {
    let n = 0
    m.deps.io.ask = async () => {
      n++
      await at[n]?.()
      return true
    }
    return () => n
  }
  /** Runs `apps revoke` for something the catalog does not hold as approved. */
  const revokeUnlisted = async (home: string) => {
    const { runCli } = await import('../../src/cli-main.ts')
    await runCli(
      ['apps', 'revoke', 'probe'],
      { out() {}, err() {}, prompt: async () => '', now: () => 0, sleep: async () => {} },
      { TALOS_APP_HOME: home },
    )
  }
  const revokeLog = (home: string) => join(appPaths(home).dir, 'revokes.log')

  it('a revoke of a new app after its y wins, though the catalog does not hold the app yet', async () => {
    const first = await approved()
    drop(first.home)
    const next = await rescan(first)
    during(next, { 2: () => revokeUnlisted(first.home) })
    await next.run()
    expect(states(first.home)).toEqual({ probe: ['declined'], other: ['approved'] })
  })

  for (const [what, damage] of [
    ['a line cut off', (f: string) => writeFileSync(f, '"pro')],
    ['a line that is no name', (f: string) => writeFileSync(f, '7\n')],
    ['a folder in its place', (f: string) => mkdirSync(f)],
  ] as const) {
    it(`stops without writing when the revokes made since the y are unreadable: ${what}`, async () => {
      const first = await approved()
      const before = readFileSync(first.P.catalog, 'utf8')
      const next = await rescan(first)
      next.deps.io.askText = async (_q, d) => {
        if (!existsSync(revokeLog(first.home))) damage(revokeLog(first.home))
        return d
      }
      during(next, {})
      await expect(next.run()).rejects.toThrow(ScanStop)
      expect(readFileSync(first.P.catalog, 'utf8')).toBe(before)
    })
  }
})
