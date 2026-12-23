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
import { DirectAuthError, type DirectConnector, type DirectSession, type DirectTool } from '../../src/apps/direct.ts'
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
  version?: string | undefined
  answers?: Parameters<typeof scriptedIO>[0]
  contents?: RawContent[]
  home?: string
  connector?: DirectConnector
  relayUrl?: string
  secrets?: { kc: MemoryKeychain; secrets: ServerSecrets }
  liveVersion?: string
  check?: boolean
  extraServers?: RawServer[]
  onStatus?: (n: number) => void
  readError?: Error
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
  const src = new ScriptedSource(
    'version' in opts ? opts.version : '2.1.312',
    [server, ...(opts.extraServers ?? [])],
    { [`probe:${URI}`]: opts.contents ?? probe.contents },
    opts.onStatus,
    opts.readError,
  )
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
    liveVersion: opts.liveVersion,
    check: opts.check ?? false,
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
    expect(m.t.asked).toEqual(['Approve this app? y/N'])
    expect(m.src.modelTurns).toBe(0)
    expect(m.src.closed).toBe(true)
  })
  it('with y: one approval, a label and a show choice; catalog, pinned HTML (0600), hooks and scan.log written', async () => {
    const m = await mk({ answers: { ask: [true], text: ['Notes board', 'ask'] } })
    const r = await m.run()
    const c = r.catalog
    const s = c?.servers[0]
    const res = s?.resources[0]
    expect(res?.state).toBe('approved')
    expect(res?.owner).toEqual({ label: 'Notes board', show: 'ask', direct: false })
    expect(c?.claude_code_version).toBe('2.1.312')
    expect(c?.rev).toBe(1)
    expect(s?.tool_prefix).toBe('mcp__probe__')
    expect(s?.tools.map((t) => t.name).sort()).toEqual([
      'app_only_refresh',
      'big',
      'forged_oversize',
      'model_only',
      'read_note',
      'set_note',
      'show_widget',
    ])
    expect(readCatalog(m.P).ok).toBe(true)
    const pinned = join(m.P.resources, `${res?.html_sha256}.html`)
    expect(statSync(pinned).mode & 0o777).toBe(0o600)
    expect(statSync(m.P.catalog).mode & 0o777).toBe(0o600)
    const settings = JSON.parse(readFileSync(join(m.agentDir, '.claude', 'settings.local.json'), 'utf8'))
    expect(settings.hooks.PreToolUse[0].matcher).toBe('^mcp__probe__.*')
    expect(settings.hooks.PreToolUse[0].hooks[0].onFailure).toBe('block')
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(
      'bun run --cwd /repo/apps/bridge --silent cli hook pre-tool-use',
    )
    expect(existsSync(m.P.scanLog)).toBe(true)
    expect(m.t.text()).toContain('Every MCP server in this folder starts once')
  })
  it('the screen lists every tool with its run rule and asks exactly one y/N (no per-tool question)', async () => {
    const m = await mk({ answers: { ask: [true] } })
    await m.run()
    const text = m.t.text()
    expect(text).toContain('read_note  [agent + app]  runs without a tap (server says read-only)')
    expect(text).toContain('set_note  [agent + app]  asks you each time')
    expect(text).toContain('show_widget  [agent + app]  asks you each time')
    expect(text).toContain('app_only_refresh  [app only]  asks you each time')
    expect(text).toContain('model_only  [agent only]  asks you each time')
    expect(text).toContain('whenever its buttons ask. The server decides those labels')
    expect(m.t.asked.length).toBe(1)
    expect(m.t.texts.length).toBe(2) // label and show
    expect(text).toContain('may connect to: https://api.example.com')
  })
  it('a rescan with nothing changed keeps the decision and the owner choices without asking again', async () => {
    const first = await mk({ answers: { ask: [true], text: ['Notes board', 'ask'] } })
    await first.run()
    const again = await mk({ home: first.home, secrets: first.sec, answers: { ask: [] } })
    const r = await again.run()
    expect(again.t.asked).toEqual([])
    expect(r.catalog?.servers[0]?.resources[0]?.owner).toEqual({ label: 'Notes board', show: 'ask', direct: false })
    expect(r.catalog?.rev).toBe(2)
  })
  it('a changed CSP (same HTML) asks again, with the diff', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const drift = await mk({
      home: first.home,
      secrets: first.sec,
      env: { PROBE_GEN: '1', PROBE_DRIFT: 'csp' },
      answers: { ask: [false] },
    })
    const r = await drift.run()
    expect(drift.t.asked.length).toBe(1)
    expect(drift.t.text()).toContain('Changed since you last approved it:')
    expect(drift.t.text()).toContain('now may also connect to: https://api2.example.com')
    expect(r.catalog?.servers[0]?.resources[0]?.state).toBe('declined') // the new key was declined
  })
  it('changed HTML asks again and says so', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const drift = await mk({
      home: first.home,
      secrets: first.sec,
      env: { PROBE_GEN: '1', PROBE_DRIFT: 'html' },
      answers: { ask: [true] },
    })
    await drift.run()
    expect(drift.t.text()).toContain('HTML changed')
    expect(drift.t.asked.length).toBe(1)
  })
  it('a relabelled tool asks again and names the tool and what its run rule becomes', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const drift = await mk({
      home: first.home,
      secrets: first.sec,
      env: { PROBE_GEN: '1', PROBE_DRIFT: 'annotations' },
      answers: { ask: [false] },
    })
    await drift.run()
    const text = drift.t.text()
    expect(text).toContain('`set_note` is now marked read-only, so it would run without a tap')
    expect(text).toContain('`read_note` is no longer marked read-only')
    expect(drift.t.asked.length).toBe(1)
  })
  it('a rescan after a resource went needs_reapproval asks again with the stored reason', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const cat = readCatalog(first.P)
    if (!cat.ok || !cat.catalog) throw new Error('no catalog')
    const c = structuredClone(cat.catalog)
    const r0 = c.servers[0]?.resources[0]
    if (r0) {
      r0.state = 'needs_reapproval'
      r0.reapproval_diff = '`read_note` is labelled differently than when you approved it'
    }
    writeFileSync(first.P.catalog, JSON.stringify(c))
    const again = await mk({ home: first.home, secrets: first.sec, answers: { ask: [true] } })
    const r = await again.run()
    expect(again.t.asked.length).toBe(1)
    expect(r.catalog?.servers[0]?.resources[0]?.state).toBe('approved')
  })
  it('refuses a label that could pass for Talos UI, re-asks, and falls back to the default', async () => {
    const m = await mk({ answers: { ask: [true], text: ['Talos approve', 'Notes board', 'ask'] } })
    const r = await m.run()
    expect(m.t.text()).toContain('A label can\'t contain "talos"')
    expect(r.catalog?.servers[0]?.resources[0]?.owner.label).toBe('Notes board')
    // five bad labels in a row fall back to a plain one
    const bad = ['Talos', 'Approve', 'Card', 'Sign in', 'Password', 'ask']
    const m2 = await mk({ answers: { ask: [true], text: bad } })
    expect((await m2.run()).catalog?.servers[0]?.resources[0]?.owner.label).toBe('App')
  })
})

describe('refusals at scan', () => {
  const html = (body: string) => [
    {
      uri: URI,
      mimeType: 'text/html;profile=mcp-app',
      text: body,
      _meta: { ui: { csp: { connectDomains: ['https://api.example.com'] } } },
    },
  ]
  const refusedWith = async (c: RawContent[], opts: Parameters<typeof mk>[0] = {}) => {
    const m = await mk({ contents: c, answers: { ask: [true] }, ...opts })
    const r = await m.run()
    const res = r.catalog?.servers[0]?.resources[0]
    expect(res?.state).toBe('refused')
    expect(m.t.asked).toEqual([]) // never asked
    expect(existsSync(join(m.agentDir, '.claude', 'settings.local.json'))).toBe(false)
    return { res, m }
  }
  it('unpinned remote code', async () => {
    const { res } = await refusedWith([
      {
        ...(html('<script src="https://cdn.example.com/a.js"></script>')[0] as RawContent),
        _meta: { ui: { csp: { resourceDomains: ['https://cdn.example.com'] } } },
      },
    ])
    expect(res?.reason).toContain('Code not pinned')
  })
  it('inline handlers', async () => {
    const { res } = await refusedWith(html('<button onclick="go()">x</button>'))
    expect(res?.reason).toContain('uses inline handlers')
  })
  it('a CSP that names the relay host, or a wildcard that covers it', async () => {
    const c = (d: string) => [
      { ...(html('<p>x</p>')[0] as RawContent), _meta: { ui: { csp: { connectDomains: [d] } } } },
    ]
    const a = await refusedWith(c('https://relay.example.com'))
    expect(a.res?.reason).toBeDefined()
    const b = await refusedWith(c('https://*.example.com'))
    expect(b.res?.reason).toBeDefined()
  })
  it('invalid CSP entries are reported, never dropped', async () => {
    const { res } = await refusedWith([
      {
        ...(html('<p>x</p>')[0] as RawContent),
        _meta: { ui: { csp: { connectDomains: ['http://api.example.com', 'https://*.com', '*'] } } },
      },
    ])
    expect(res?.reason).toContain('invalid CSP entries')
  })
  it('a blob page is decoded and checked just like a text one', async () => {
    const m = await mk({
      contents: [
        { uri: URI, mimeType: 'text/html; profile=mcp-app', blob: Buffer.from('<p>ok</p>').toString('base64') },
      ],
      answers: { ask: [true] },
    })
    const r = await m.run()
    expect(r.catalog?.servers[0]?.resources[0]?.state).toBe('approved')
  })
})

describe('server statuses', () => {
  const others: RawServer[] = [
    { name: 'needs', status: 'needs-auth', source: 'user' },
    { name: 'broken', status: 'failed', source: 'user', error: 'spawn ENOENT' },
    { name: 'off', status: 'disabled', source: 'user' },
  ]
  it('needs-auth, failed and disabled are reported and skipped; the rest still scans', async () => {
    const m = await mk({ extraServers: others, answers: { ask: [false] } })
    const r = await m.run()
    expect(r.skipped.map((s) => s.server).sort()).toEqual(['broken', 'needs', 'off'])
    expect(m.t.text()).toContain("sign in from an interactive `claude` session's /mcp first")
    expect(m.t.text()).toContain('broken: failed to start (spawn ENOENT)')
    expect(r.catalog?.servers.length).toBe(1)
  })
  it('a server skipped now keeps its old catalog entry untouched', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const again = await mk({
      home: first.home,
      secrets: first.sec,
      server: { status: 'needs-auth', tools: undefined, config: undefined },
    })
    const r = await again.run()
    expect(r.skipped[0]?.server).toBe('probe')
    expect(r.catalog?.servers[0]?.resources[0]?.state).toBe('approved')
    expect(again.t.asked).toEqual([])
  })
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
    expect(spy.connects.length).toBe(1)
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
    expect(m.t.text()).toContain(
      "Talos keeps a copy of this server's settings, headers included, in your login Keychain.",
    )
    // the deny entries are written for a server with a Keychain copy
    const settings = JSON.parse(readFileSync(join(m.agentDir, '.claude', 'settings.local.json'), 'utf8'))
    expect(settings.permissions.deny).toContain('Bash(security find-generic-password:*)')
  })
  it('an error that carries a header value is redacted before it can be printed', async () => {
    const m = await mk({
      server: {
        ...httpServer(),
        status: 'failed',
        error: `401 Unauthorized for ${PLANT} at https://mcp.example.com`,
        tools: undefined,
      },
    })
    await m.run()
    expect(m.t.text()).toContain('failed to start')
    expect(m.t.text()).not.toContain('plant-7f3a91c2d4e5')
    expect(m.t.text()).toContain('***')
  })
  it('a verification connect that fails with the header in its message does not leak it', async () => {
    const spy = new SpyConnector([], new Error(`connect failed with ${PLANT}`))
    const m = await mk({ server: httpServer(), connector: spy, answers: { ask: [true] } })
    await m.run()
    expect(m.t.text()).not.toContain('plant-7f3a91c2d4e5')
    expect(m.t.text()).toContain("Talos couldn't reach this server for its own session")
  })
  it('a changed header or URL moves the fingerprint, so the next scan asks again', async () => {
    const probe = await readProbe()
    const first = await mk({
      server: httpServer(),
      connector: new SpyConnector(mcpTools(probe)),
      answers: { ask: [true] },
    })
    await first.run()
    const same = await mk({
      home: first.home,
      secrets: first.sec,
      server: httpServer(),
      connector: new SpyConnector(mcpTools(probe)),
      answers: { ask: [] },
    })
    await same.run()
    expect(same.t.asked).toEqual([])
    const rotated = await mk({
      home: first.home,
      secrets: first.sec,
      server: httpServer({ Authorization: 'Bearer rotated-0000000000' }),
      connector: new SpyConnector(mcpTools(probe)),
      answers: { ask: [false] },
    })
    await rotated.run()
    expect(rotated.t.asked.length).toBe(1)
    expect(rotated.t.text()).toContain("the server's launch command, URL or headers changed")
  })
  it("Claude Code and the server disagreeing on a tool's labels makes it ask each time, and the screen says why", async () => {
    const probe = await readProbe()
    // the server (direct) calls show_widget read-only; Claude Code's view of it has no annotations
    const direct = mcpTools(probe).map((t) =>
      t.name === 'show_widget' ? { ...t, annotations: { readOnlyHint: true, destructiveHint: false } } : t,
    )
    const m = await mk({ server: httpServer({}), connector: new SpyConnector(direct), answers: { ask: [true] } })
    const r = await m.run()
    expect(r.catalog?.servers[0]?.ask_each_time).toEqual(['show_widget'])
    expect(m.t.text()).toContain(
      '`show_widget`: Claude Code and the server disagree on its labels, so it asks you each time.',
    )
    // the catalog takes the direct (raw) triple
    expect(r.catalog?.servers[0]?.tools.find((t) => t.name === 'show_widget')?.read_only).toBe(true)
  })
  it('a 401 with no headers marks the server oauth and points at apps login', async () => {
    const m = await mk({
      server: httpServer({}),
      connector: new SpyConnector([], new DirectAuthError('sign-in needed')),
      answers: { ask: [true] },
    })
    const r = await m.run()
    expect(r.catalog?.servers[0]?.direct?.auth).toBe('oauth')
    expect(m.t.text()).toContain('run talos-app apps login <server> on this Mac')
  })
  it("a Keychain that cannot be written refuses the server's apps with a plain reason and keeps the old catalog", async () => {
    const sec = memSecrets()
    sec.kc.failWith = new Error('locked')
    const m = await mk({ secrets: sec, answers: { ask: [true] } })
    const r = await m.run()
    expect(r.catalog?.servers[0]?.resources[0]?.state).toBe('refused')
    expect(r.catalog?.servers[0]?.resources[0]?.reason).toContain('login Keychain')
    expect(m.t.asked).toEqual([])
  })
})

describe('--check', () => {
  it('prints drift, asks nothing, writes nothing', async () => {
    const first = await mk({ answers: { ask: [true] } })
    await first.run()
    const before = readFileSync(first.P.catalog, 'utf8')
    const settingsBefore = readFileSync(join(first.agentDir, '.claude', 'settings.local.json'), 'utf8')
    const chk = await mk({
      home: first.home,
      secrets: first.sec,
      check: true,
      env: { PROBE_GEN: '1', PROBE_DRIFT: 'annotations' },
    })
    const r = await chk.run()
    expect(chk.t.asked).toEqual([])
    expect(chk.t.texts).toEqual([])
    expect(r.drift.length).toBeGreaterThan(0)
    expect(chk.t.text()).toContain('drift: probe ui://probe/view.html:')
    expect(chk.t.text()).toContain('`set_note` is now marked read-only')
    expect(readFileSync(first.P.catalog, 'utf8')).toBe(before)
    expect(existsSync(join(chk.agentDir, '.claude'))).toBe(false)
    expect(readFileSync(join(first.agentDir, '.claude', 'settings.local.json'), 'utf8')).toBe(settingsBefore)
  })
})

it('repairs damaged approved bytes and preserves the catalog when repair fails', async () => {
  const first = await mk({ answers: { ask: [true] } })
  const res = (await first.run()).catalog!.servers[0]!.resources[0]!
  const pin = join(first.P.resources, res.html_sha256 + '.html')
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

it('pins only the unique document matching the requested URI', async () => {
  const target = { uri: URI, mimeType: 'text/html;profile=mcp-app', text: '<p>Requested board</p>' }
  const other = { ...target, uri: 'ui://probe/overview.html', text: '<p>Overview</p>' }
  const scan = await mk({ answers: { ask: [true] }, contents: [other, target] })
  const res = (await scan.run()).catalog!.servers[0]!.resources[0]!
  expect(readFileSync(join(scan.P.resources, res.html_sha256 + '.html'), 'utf8')).toBe(target.text)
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

it('defaults remote card-gated apps to ask with no direct session', async () => {
  for (const type of ['http', 'sse']) {
    const connector = new SpyConnector([], new Error('offline'))
    const scan = await mk({
      connector,
      answers: { ask: [true] },
      server: {
        source: 'local',
        config: { type, url: 'https://apps.example.com/mcp' },
        tools: [{ name: 'show_board', _meta: { ui: { resourceUri: URI } } }],
      },
    })
    const server = (await scan.run()).catalog!.servers[0]!
    expect(server.resources[0]?.owner.show).toBe('ask')
    expect(server.direct).toBeUndefined()
    expect(connector.connects).toEqual([])
  }
})

it('a read-only scan of a new app writes nothing under the home folder and still counts a real refusal', async () => {
  const empty = await mk({ server: { tools: [] } })
  await empty.run()
  const snapshot = () =>
    allFiles(empty.home)
      .sort()
      .map((p) => [p, readFileSync(p, 'utf8')])
  const before = snapshot()
  const check = await mk({ home: empty.home, secrets: empty.sec, check: true })
  const result = await check.run()
  expect(result.refused).toBe(0)
  expect(snapshot()).toEqual(before)
  const bad = await mk({ home: empty.home, secrets: empty.sec, check: true, contents: [] })
  const refusedResult = await bad.run()
  expect(refusedResult.refused).toBe(1)
  expect(snapshot()).toEqual(before)
})

it('a scan preserves a strict setting turned off while the approval prompt is open', async () => {
  const first = await mk({ answers: { ask: [true] } })
  await first.run()
  const { runCli } = await import('../../src/cli-main.ts')
  const io = { out() {}, err() {}, prompt: async () => '', now: first.deps.now, sleep: first.deps.sleep }
  const strict = (value: string) => runCli(['apps', 'strict', value], io, { TALOS_APP_HOME: first.home })
  expect(await strict('on')).toBe(0)
  const next = await mk({ home: first.home, secrets: first.sec, env: { PROBE_GEN: '1', PROBE_DRIFT: 'html' } })
  let revAtPrompt = 0
  next.deps.io.ask = async () => {
    expect(await strict('off')).toBe(0)
    const current = readCatalog(first.P)
    expect(current.ok && current.catalog?.strict).toBe(false)
    revAtPrompt = (current.ok && current.catalog?.rev) || 0
    return true
  }
  await next.run()
  const saved = readCatalog(first.P)
  expect(saved.ok && saved.catalog?.strict).toBe(false)
  // a new revision, so a running bridge notices the scan
  expect(saved.ok && saved.catalog?.rev).toBe(revAtPrompt + 1)
})

describe('a decision made elsewhere while a scan is open', () => {
  type Mk = Awaited<ReturnType<typeof mk>>
  const LABELS = '`read_note` is labelled differently than when you approved it'
  const catalogOf = (home: string) => {
    const c = readCatalog(appPaths(home))
    if (!c.ok || !c.catalog) throw new Error('no catalog')
    return c.catalog
  }
  const revoke = async (home: string, target = 'probe') => {
    const { runCli } = await import('../../src/cli-main.ts')
    const io = { out() {}, err() {}, prompt: async () => '', now: () => 0, sleep: async () => {} }
    expect(await runCli(['apps', 'revoke', target], io, { TALOS_APP_HOME: home })).toBe(0)
  }
  /** What the live bridge writes when it finds a server's labels changed. */
  const mark = (home: string, server = 'probe', diff = LABELS) => {
    const c = structuredClone(catalogOf(home))
    c.rev += 1
    for (const s of c.servers)
      if (s.server === server)
        for (const r of s.resources) {
          r.state = 'needs_reapproval'
          r.reapproval_diff = diff
        }
    writeCatalog(appPaths(home), c)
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
  const rescan = async (first: Mk, opts: { changed?: boolean; server?: Partial<RawServer> } = {}) => {
    const next = await mk({
      home: first.home,
      secrets: first.sec,
      extraServers: [other(first)],
      ...(opts.changed ? { env: { PROBE_GEN: '1', PROBE_DRIFT: 'html' } } : {}),
      ...(opts.server ? { server: opts.server } : {}),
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
  const pins = (m: Mk) => readdirSync(m.P.resources)
  const hookText = (m: Mk) => readFileSync(join(m.agentDir, '.claude', 'settings.local.json'), 'utf8')

  it('a revoke during the prompt for another app keeps the revoked app off, and the scan says so', async () => {
    const first = await approved()
    const next = await rescan(first)
    during(next, { 1: () => revoke(first.home) })
    const result = await next.run()
    expect(states(first.home)).toEqual({ probe: ['declined'], other: ['approved'] })
    expect(result.approved).toBe(1)
    expect(next.t.text()).toContain('(probe) was turned off while this scan was open; it stays off.')
    expect(next.t.text()).toContain('1 approved, 0 refused')
    expect(hookText(next)).not.toContain('mcp__probe__')
  })

  it('a revoke made after the y for that same app wins, whichever later prompt is open', async () => {
    const first = await approved()
    const next = await rescan(first, { changed: true })
    const asked = during(next, { 2: () => revoke(first.home) })
    const result = await next.run()
    expect(asked()).toBe(2)
    expect(states(first.home)).toEqual({ probe: ['declined'], other: ['approved'] })
    expect(result.approved).toBe(1)
    expect(next.t.text()).toContain('(probe) was turned off while this scan was open; it stays off.')
    // the new HTML of the app that is off again is not kept
    expect(pins(next)).toEqual([
      `${catalogOf(first.home).servers.find((s) => s.server === 'other')?.resources[0]?.html_sha256}.html`,
    ])
  })

  for (const changed of [false, true]) {
    it(`a needs-re-approval mark survives for an app the scan ${changed ? 'just approved' : 'carried over'}, and the text says what to do`, async () => {
      const first = await approved()
      const next = await rescan(first, { changed })
      during(next, { [changed ? 2 : 1]: () => mark(first.home) })
      const result = await next.run()
      expect(states(first.home)).toEqual({ probe: ['needs_reapproval'], other: ['approved'] })
      const saved = catalogOf(first.home).servers.find((s) => s.server === 'probe')?.resources[0]
      expect(saved?.reapproval_diff).toBe(LABELS)
      expect(result.approved).toBe(1)
      expect(next.t.text()).toContain(
        '(probe) changed its labels while this scan was open. Run `talos-app apps scan` again to re-approve it.',
      )
      expect(next.t.text()).not.toContain('stays off')
      // the guard hook stays on for an app that waits for re-approval
      expect(hookText(next)).toContain('mcp__probe__')
    })
  }

  it('a revoke is matched to its own server and source', async () => {
    const twin = await mk({ answers: { ask: [true, true] } })
    twin.src.servers.push({ ...other(twin), name: 'probe', source: 'user' })
    await twin.run()
    expect(catalogOf(twin.home).servers.map((s) => s.source)).toEqual(['local', 'user'])
    const next = await rescan(twin)
    next.src.servers.push({ ...other(twin), name: 'probe', source: 'user' })
    during(next, { 1: () => revoke(twin.home, 'probe@user') })
    const result = await next.run()
    expect(
      catalogOf(twin.home)
        .servers.map((s) => `${s.server}@${s.source} ${s.resources[0]?.state}`)
        .sort(),
    ).toEqual(['other@local approved', 'probe@local approved', 'probe@user declined'])
    expect(result.approved).toBe(2)
  })

  it('an approval whose catalog entry is gone at the write is not brought back', async () => {
    for (const gone of [drop, (home: string) => unlinkSync(appPaths(home).catalog)]) {
      const first = await approved()
      const next = await rescan(first)
      during(next, { 1: () => gone(first.home) })
      const result = await next.run()
      expect(states(first.home)).toEqual({ probe: ['needs_reapproval'], other: ['approved'] })
      expect(result.approved).toBe(1)
      expect(next.t.text()).toContain('(probe) was removed from the catalog while this scan was open.')
    }
  })

  it('a no given in this scan stays a no', async () => {
    const first = await approved()
    const next = await rescan(first, { changed: true })
    let n = 0
    next.deps.io.ask = async () => {
      if (++n === 2) mark(first.home)
      return n === 2
    }
    await next.run()
    expect(states(first.home)).toEqual({ probe: ['declined'], other: ['approved'] })
  })

  it("another scan's no or refusal wins over a carried-over approval, and its approval never turns a no into a yes", async () => {
    const rewrite = (home: string, state: 'approved' | 'declined' | 'refused') => {
      const c = structuredClone(catalogOf(home))
      const r = c.servers.find((s) => s.server === 'probe')?.resources[0]
      if (!r) throw new Error('no probe entry')
      Object.assign(r, { state, approval_key: 'a'.repeat(64) })
      writeCatalog(appPaths(home), c)
    }
    for (const [start, later, want] of [
      ['approved', 'declined', 'declined'],
      ['approved', 'refused', 'refused'],
      ['declined', 'approved', 'declined'],
    ] as const) {
      const first = await approved()
      if (start === 'declined') await revoke(first.home)
      const key = catalogOf(first.home).servers[0]?.resources[0]?.approval_key
      const next = await rescan(first)
      during(next, { 1: () => rewrite(first.home, later) })
      const result = await next.run()
      expect(states(first.home)).toEqual({ probe: [want], other: ['approved'] })
      expect(result.approved).toBe(1)
      // the entry keeps the version this scan saw
      expect(catalogOf(first.home).servers.find((s) => s.server === 'probe')?.resources[0]?.approval_key).toBe(
        key as string,
      )
    }
  })

  it('stops without writing when the catalog can no longer be read, as a revoke could be lost', async () => {
    const first = await approved()
    const next = await rescan(first)
    during(next, { 1: () => writeFileSync(first.P.catalog, '{ broken') })
    await expect(next.run()).rejects.toThrow(ScanStop)
    expect(readFileSync(first.P.catalog, 'utf8')).toBe('{ broken')
    expect(next.src.closed).toBe(true)
  })

  /** Runs `apps revoke` for something the catalog does not hold as approved. */
  const revokeUnlisted = async (home: string, target: string) => {
    const { runCli } = await import('../../src/cli-main.ts')
    const err: string[] = []
    const io = {
      out() {},
      err: (l: string) => err.push(l),
      prompt: async () => '',
      now: () => 0,
      sleep: async () => {},
    }
    const code = await runCli(['apps', 'revoke', target], io, { TALOS_APP_HOME: home })
    return { code, err: err.join('\n') }
  }
  const revokeLog = (home: string) => join(appPaths(home).dir, 'revokes.log')

  it('a revoke of a new app after its y wins, though the catalog does not hold the app yet', async () => {
    for (const target of ['probe', 'probe@local']) {
      const first = await approved()
      drop(first.home)
      const next = await rescan(first)
      let said = { code: 0, err: '' }
      during(next, {
        2: async () => {
          said = await revokeUnlisted(first.home, target)
        },
      })
      const result = await next.run()
      expect(states(first.home)).toEqual({ probe: ['declined'], other: ['approved'] })
      expect(result.approved).toBe(1)
      expect(next.t.text()).toContain('(probe) was turned off while this scan was open; it stays off.')
      expect(said.code).toBe(1)
      expect(said.err).toContain('it is turned off when that scan finishes')
    }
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

  it('a revoke that cannot be noted for an open scan still turns the app off, and says what is missing', async () => {
    const first = await approved()
    mkdirSync(revokeLog(first.home))
    const { code, err } = await revokeUnlisted(first.home, 'probe')
    expect(code).toBe(1)
    expect(err).toContain('revokes.log')
    expect(states(first.home)).toEqual({ probe: ['declined'] })
  })
})
