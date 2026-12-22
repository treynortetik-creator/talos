import { afterEach, beforeEach, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  AGENT_REFUSED_NAMES,
  apiSourceOf,
  createDeviceKey,
  MAIN_RESTART,
  mainBeatOf,
  newId,
  newUlid,
  resolveConfigChanges,
  signOwnerFrame,
} from '@talos-app/protocol'
import { buildCard, FakeRelay, fakeSdkQuery, loadExampleConfig, sdkResult, t } from '@talos-app/testkit'
import { appPaths } from '../../src/apps/paths.ts'
import { CardLedger } from '../../src/cards-ledger.ts'
import { runCli } from '../../src/cli.ts'
import type { Clock } from '../../src/clock.ts'
import type { BridgeContext } from '../../src/context.ts'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { openHistory } from '../../src/history-store.ts'
import { claimMainInbound, mainEmitter, queueMainInbound } from '../../src/main-inbound.ts'
import {
  MAIN_CONTEXT_FILE,
  MAIN_POINTER,
  MAIN_SWITCH_FILE,
  MAIN_SWITCH_MAX_AGE_MS,
  MAIN_SWITCH_REFRESH_MS,
  MAIN_TURN_FILE,
  mainSwitchPending,
  raiseMainWake,
} from '../../src/main-wake.ts'
import { readMcpOff, setMcpOff } from '../../src/mcp-off.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { UsagePool } from '../../src/router/usage-pool.ts'
import { sdkDesktopPath } from '../../src/sdk-thread/default-runtime.ts'
import { TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { threadTraceService } from '../../src/sdk-thread/trace-service.ts'
import { readMainMcpServers } from '../../src/session/main-mcp-servers.ts'
import { askMainCommand } from '../../src/session/sdk-main-command.ts'
import { readMainInventory } from '../../src/session/sdk-main-inventory.ts'
import {
  applyControl,
  claimControl,
  readSupervisorConfig,
  saveMainFlag,
  stopMarkerKind,
} from '../../src/supervisor/cli.ts'
import { firstStartWiring } from '../../src/supervisor/first-start-wiring.ts'
import { withFlagValue } from '../../src/supervisor/flag-value.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { MAIN_INIT_MS, MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { mainStateText } from '../../src/supervisor/main-state.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { restartActorWiring } from '../../src/supervisor/restart-wiring.ts'
import { checkTakeover, procOf, readBridgePid } from '../../src/supervisor/takeover.ts'
import { lastFlagValue } from '../../src/supervisor/worker-policy.ts'
import { TokenLedger } from '../../src/usage/token-ledger.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { startHarness } from '../helpers.ts'
import { sdkSpawn } from '../sdk-thread/sdk-spawn.ts'
import { cleanFakeMainHosts, FakeHost, READY } from './fake-main-host.ts'

afterEach(cleanFakeMainHosts)
// These are the Linux rules (main.runtime in supervisor.json); the Mac's are in main-mac.test.ts. The tests also run on a Mac.
const hostWas = superviseHost.platform
beforeEach(() => {
  superviseHost.platform = 'linux'
})
afterEach(() => {
  superviseHost.platform = hostWas
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function world(signedIn: boolean | Record<string, unknown> = true, sdkOptions: Record<string, unknown> = {}) {
  // The bridge refuses a chat socket past sun_path (104 bytes on macOS, 108 on Linux, counting the NUL; local-chat.ts), and a CI
  // runner's per-run TMPDIR can be long enough to push <home>/run/chat.sock past it. Fall back to /tmp when it would.
  const sockMax = process.platform === 'darwin' ? 104 : 108
  const base =
    Buffer.byteLength(join(tmpdir(), 'talos-sdkhost-XXXXXX', 'run', 'chat.sock')) < sockMax ? tmpdir() : '/tmp'
  const home = mkdtempSync(join(base, 'talos-sdkhost-'))
  roots.push(home)
  const id = '11111111-2222-3333-4444-555555555555'
  const cfg = {
    agent_dir: home,
    claude_path: process.execPath,
    main: { runtime: 'sdk' },
    args: ['--model', 'sonnet', '--effort=high', '--rc', '--dangerously-load-development-channels', 'server:talos-app'],
    session: { id, conversation_seen: false },
  }
  const save = () => writeFileSync(join(home, 'supervisor.json'), JSON.stringify(cfg))
  save()
  // kept so a test can sign in after a refusal: the fake child reads the account when it initializes
  const sdkOpts: { account?: Record<string, unknown> | null } & Record<string, unknown> = {
    ...(signedIn === true ? {} : signedIn === false ? { account: null } : { account: signedIn }),
    ...sdkOptions,
  }
  const sdk = fakeSdkQuery(sdkOpts)
  let now = 100
  const audit: string[] = []
  const auditFields: Record<string, string>[] = []
  const history = openHistory(join(home, 'history.sqlite'))
  new WorkerStore(history.db)
  history.close()
  const pane = new FakeHost()
  const deps: MainDeps = {
    host: pane,
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    saveFlag: (flag, value) => saveMainFlag(home, flag, value),
    newSessionId: () => id,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, home),
    loginEnv: () => ({ HOME: home, TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => cfg.session.conversation_seen,
    markConversationSeen: () => {
      cfg.session.conversation_seen = true
      save()
    },
    random: () => 0,
    now: () => now,
    wallMs: () => now * 1000,
    isDir: () => true,
    audit: (e: string, f?: Record<string, string>) => {
      audit.push(e)
      auditFields.push({ event: e, ...f })
    },
    publish: () => {},
  }
  const host = new MainSdkHost(deps, home, sdk.queryFn)
  return {
    host,
    deps,
    pane,
    sdk,
    sdkOpts,
    cfg,
    home,
    id,
    audit,
    auditFields,
    save,
    advanceTo: (s: number) => {
      now = s
    },
    advance: async (s: number) => {
      now += s
      await host.tick()
    },
    pending: () => {
      const history = openHistory(join(home, 'history.sqlite'))
      try {
        new CardLedger(history).create(buildCard({ thread_id: 'general' }))
      } finally {
        history.close()
      }
    },
  }
}
const quietIo = { out: () => {}, err: () => {}, prompt: async () => 'n', sleep: async () => {}, now: () => Date.now() }
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
// Connect exactly the server this query was given, including launching the installed stdio entry.
async function connectMainTools(options: Options, recoveryHost = false) {
  const entry = options.mcpServers?.['talos-app']
  const client = new Client({ name: 'main', version: '2.1.0' })
  if (entry && 'command' in entry) {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(options.env ?? {})) if (value !== undefined) env[key] = value
    // Give a stdio-only query the independent recovery host: the signed Start must coexist with its holder.
    const args = recoveryHost
      ? ['--preload', join(import.meta.dir, 'independent-bridge-fixture.ts'), ...(entry.args ?? [])]
      : entry.args
    await client.connect(new StdioClientTransport({ ...entry, args, cwd: options.cwd, env: { ...env, ...entry.env } }))
  } else if (entry?.type === 'sdk') {
    const [caller, receiver] = InMemoryTransport.createLinkedPair()
    await entry.instance.connect(receiver)
    await client.connect(caller)
  } else throw new Error('Missing Talos MCP server')
  return client
}

it(
  'keeps the same phone bridge through a signed Stop and a second SDK launch',
  async () => {
    const w = world()
    const phone = await startHarness({ home: w.home, startBridge: false })
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '' })
    const apps = appPaths(w.home)
    mkdirSync(apps.dir, { recursive: true })
    writeFileSync(apps.liveVersion, '2.1.312\n')
    writeFileSync(join(w.home, 'bridge.env'), `TALOS_APP_RELAY_URL=${phone.relay.httpUrl}\nTALOS_APP_APPS=1\n`)
    w.deps.takeover = async (ourPgids) =>
      checkTakeover({
        ourPgids,
        bridgePid: readBridgePid(join(w.home, 'bridge.pid')),
        botPid: null,
        agents: [],
        proc: procOf,
      })
    let tools: Client | undefined
    expect(takeLock(w.home)).toBe(true)
    try {
      await w.host.start()
      expect(w.host.status().phase).toBe('running')
      tools = await connectMainTools(w.sdk.last().options, true)
      expect((await tools.listTools()).tools.map((tool) => tool.name)).toContain('list_threads')
      const hello = await phone.relay.expectFrame('hello', (f) => f.role === 'bridge')
      expect(hello.client.features).toContain('main-control/1')
      // the relay counts the Mac online only once it has answered that hello with `ready` (the phone hears it as presence): a
      // Stop sent between the two is refused as mac_offline
      await phone.relay.expectFrame('presence', (f) => f.bridge_online === true, { direction: 'to_app' })
      const pid = readBridgePid(join(w.home, 'bridge.pid'))?.record
      expect(pid?.pid).toBeGreaterThan(1)
      for (const action of ['stop', 'start']) {
        const req = await phone.app.sendAgentRecover(action)
        const answer = await phone.relay.expectFrame('agent.recover.result', (r) => r.control_id === req.control_id)
        expect(answer.ok).toBe(true)
        if (action === 'stop' && (w.sdk.last().options as Options).mcpServers?.['talos-app']?.type === 'sdk')
          await tools.close()
        await applyControl(w.home, claimControl(join(w.home, 'supervisor-control')), w.host)
        expect(w.host.status().phase).toBe(action === 'stop' ? 'stopped' : 'running')
        expect(stopMarkerKind(w.home)).toBe(action === 'stop' ? 'owner' : 'none')
        expect(readBridgePid(join(w.home, 'bridge.pid'))?.record).toEqual(pid)
      }
      await tools.close()
      expect(readFileSync(apps.liveVersion, 'utf8')).toBe('2.1.312\n')
      expect(w.sdk.children).toHaveLength(2)
      tools = await connectMainTools(w.sdk.last().options)
      expect((await tools.listTools()).tools.map((tool) => tool.name)).toContain('list_threads')
      const reply = await tools.callTool({ name: 'list_threads', arguments: {} })
      expect(reply.isError).not.toBe(true)
      expect(JSON.stringify(reply.content)).toContain('general')
      expect(phone.relay.frames.filter((f) => f.direction === 'from_bridge' && f.frame.type === 'hello')).toHaveLength(
        1,
      )
    } finally {
      await tools?.close()
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
      await phone.stop()
    }
  },
  t(30_000),
)

it(
  'Start on a new install with no relay and no bridge key: Main comes up and the hosted bridge stays alive (O11 #887)',
  async () => {
    const w = world()
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '' })
    // what first run does on a new install: `talos-app init` with no relay writes the settings and nothing else
    expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: w.home })).toBe(0)
    expect(existsSync(join(w.home, 'config.json'))).toBe(true)
    expect(existsSync(join(w.home, 'bridge.env'))).toBe(false)
    expect(existsSync(join(w.home, 'bridge.key'))).toBe(false)
    expect(takeLock(w.home)).toBe(true)
    let tools: Client | undefined
    try {
      await w.host.start()
      expect(w.host.status().phase).toBe('running')
      expect(w.audit).not.toContain('main_sdk_start_refused')
      const pid = readBridgePid(join(w.home, 'bridge.pid'))?.record
      expect(pid?.pid).toBeGreaterThan(1)
      tools = await connectMainTools(w.sdk.last().options)
      expect((await tools.listTools()).tools.map((tool) => tool.name)).toContain('list_threads')
      expect((await tools.callTool({ name: 'list_threads', arguments: {} })).isError).not.toBe(true)
      const owner = await createDeviceKey()
      writeJsonAtomic(join(w.home, 'run/chat-device.json'), {
        version: 1,
        devices: [{ id: owner.deviceId, pubkey_jwk: owner.publicJwk, name: 'Mac app' }],
      })
      const request = (path: string, body?: unknown) =>
        fetch(`http://localhost${path}`, {
          unix: join(w.home, 'run/chat.sock'),
          headers: { authorization: `Bearer ${readFileSync(join(w.home, 'run/chat-token'), 'utf8')}` },
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        })
      const frame = await signOwnerFrame(
        {
          v: 1,
          type: 'message',
          id: newUlid(),
          client_msg_id: newId('m'),
          device_id: owner.deviceId,
          ts: new Date().toISOString(),
          thread_id: 'general',
          text: 'First local message',
          attachments: [],
        },
        owner.privateKey,
      )
      expect((await request('/message', frame)).status).toBe(204)
      const read = await tools.callTool({ name: 'read_inbound', arguments: {} })
      expect(JSON.stringify(read.content)).toContain(frame.text)
      const reply = await tools.callTool({
        name: 'reply',
        arguments: { thread_id: 'general', text: 'First local answer' },
      })
      expect(reply.isError).not.toBe(true)
      expect(await (await request('/history')).text()).toContain('First local answer')
      // still the same bridge process after the tools were used, and no key was made on the way
      expect(readBridgePid(join(w.home, 'bridge.pid'))?.record).toEqual(pid)
      expect(existsSync(join(w.home, 'bridge.key'))).toBe(false)
      const session = w.sdk.last()
      const relay = await new FakeRelay({ bridgeAuth: 'off' }).start()
      try {
        expect(await runCli(['init', '--relay-url', relay.httpUrl], quietIo, { TALOS_APP_HOME: w.home })).toBe(0)
        await relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: t(20_000) })
        expect(w.sdk.last()).toBe(session)
        expect(w.host.status().phase).toBe('running')
        expect((await tools.callTool({ name: 'list_threads', arguments: {} })).isError).not.toBe(true)
        await expect(request('/history')).rejects.toThrow()
      } finally {
        await relay.stop()
      }
    } finally {
      await tools?.close()
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
    }
  },
  t(30_000),
)

it(
  'Start on a home with no config.json and no key makes the settings like init does, and Main comes up',
  async () => {
    const w = world()
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '' })
    expect(existsSync(join(w.home, 'config.json'))).toBe(false)
    expect(takeLock(w.home)).toBe(true)
    try {
      await w.host.start()
      expect(w.host.status().phase).toBe('running')
      const cfg = JSON.parse(readFileSync(join(w.home, 'config.json'), 'utf8'))
      expect(cfg.sdk_default).toBe(true)
      expect(w.audit).toContain('main_config_seeded')
      expect(existsSync(join(w.home, 'bridge.key'))).toBe(false)
      expect(existsSync(join(w.home, 'bridge.env'))).toBe(false)
    } finally {
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
    }
  },
  t(30_000),
)

it(
  'Start leaves an existing config.json exactly as it is',
  async () => {
    const w = world()
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '' })
    expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: w.home })).toBe(0)
    const file = join(w.home, 'config.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, `${JSON.stringify({ ...cfg, timezone: 'Pacific/Auckland' }, null, 2)}\n`)
    const before = readFileSync(file, 'utf8')
    expect(takeLock(w.home)).toBe(true)
    try {
      await w.host.start()
      expect(w.host.status().phase).toBe('running')
      expect(readFileSync(file, 'utf8')).toBe(before)
      expect(w.audit).not.toContain('main_config_seeded')
    } finally {
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
    }
  },
  t(30_000),
)

it(
  'Start on a TALOS_APP_HOME folder that does not exist makes no folder and no config.json, and says which folder is missing',
  async () => {
    const w = world()
    const login = w.deps.loginEnv
    const missing = join(w.home, 'typo-home')
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '', TALOS_APP_HOME: missing })
    expect(takeLock(w.home)).toBe(true)
    try {
      await w.host.start()
      expect(w.host.status().phase).toBe('stopped')
      expect(w.host.status().note).toContain(missing)
      expect(existsSync(missing)).toBe(false)
      expect(w.audit).not.toContain('main_config_seeded')
      expect(w.auditFields.some((f) => f.event === 'main_home_missing' && f.path === missing)).toBe(true)
    } finally {
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
    }
  },
  t(30_000),
)

it(
  'a hosted bridge that cannot start is refused at the bridge stage, not "launch settings"',
  async () => {
    const w = world()
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '' })
    const published: Array<Record<string, unknown>> = []
    w.deps.publish = (st) => void published.push(JSON.parse(JSON.stringify(st)))
    // a relay is named but there is no key for it: that bridge exits at once, which is a real refusal
    await runCli(['init'], quietIo, { TALOS_APP_HOME: w.home })
    writeFileSync(join(w.home, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://relay.example.com\n')
    expect(takeLock(w.home)).toBe(true)
    try {
      await w.host.start()
      expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
      expect(w.auditFields.find((f) => f.event === 'main_sdk_start_refused')?.stage).toBe('bridge')
      expect(w.host.status().note).toContain('bridge')
      expect(w.host.status().stage).toBe('bridge')
      // what is published (the status file is that object, plus the supervisor's pid) carries it beside note and stopReason
      expect(published.at(-1)).toMatchObject({ stage: 'bridge', stopReason: 'start_failed' })
      expect(w.host.status().note).not.toContain('launch settings')
    } finally {
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
    }
  },
  t(30_000),
)

it('leaves an explicit MCP config with the SDK even when the supervisor holds the lock', async () => {
  const w = world()
  const file = join(w.home, 'mcp.json')
  writeJsonAtomic(file, { mcpServers: { 'talos-app': { command: 'owner-bridge' } } })
  w.cfg.args.push('--mcp-config', file)
  w.save()
  expect(takeLock(w.home)).toBe(true)
  try {
    await w.host.start()
    expect(w.host.status().phase).toBe('running')
    const options = w.sdk.last().options as Options
    expect(options.extraArgs?.['mcp-config']).toBe(file)
    expect(options.mcpServers?.['talos-app']).toBeUndefined()
    expect(existsSync(join(w.home, 'bridge.pid'))).toBe(false)
  } finally {
    w.host.halt()
    await w.host.idle()
    releaseLock(w.home)
  }
})

it('both spellings of a relative MCP config start Main', async () => {
  for (const args of [['--mcp-config', 'servers.json'], ['--mcp-config=servers.json']]) {
    const w = world()
    writeJsonAtomic(join(w.home, 'servers.json'), {
      mcpServers: { 'talos-app': { command: 'owner-bridge' } },
    })
    w.cfg.args.push(...args)
    w.save()
    try {
      await w.host.start()
      expect(w.host.status().phase, args.join(' ')).toBe('running')
    } finally {
      await w.host.stop()
    }
  }
})

it('reads the owner runtime and refuses agent changes', () => {
  const w = world()
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'sdk' })
  expect(AGENT_REFUSED_NAMES).toContain('main.runtime')
  expect(resolveConfigChanges([{ path: 'main.runtime', value: 'sdk' }], loadExampleConfig('default'))).toMatchObject({
    ok: false,
  })
  w.cfg.main.runtime = 'bad'
  w.save()
  expect(readSupervisorConfig(w.home, w.home)).toHaveProperty('error')
})
it('inherits the owner’s SDK default when Main has no explicit runtime', () => {
  const w = world()
  const supervisor = join(w.home, 'supervisor.json')
  const settings =
    sdkDesktopPath(w.home, w.home, superviseHost.platform as NodeJS.Platform) ?? join(w.home, 'config.json')
  writeJsonAtomic(supervisor, { agent_dir: w.home })
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'cli' })
  writeJsonAtomic(settings, { sdk_default: true })
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'sdk' })
  writeJsonAtomic(supervisor, { agent_dir: w.home, main: { runtime: 'cli' } })
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'cli' })
  writeJsonAtomic(supervisor, { agent_dir: w.home, main: {} })
  writeJsonAtomic(settings, { sdk_default: false })
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'cli' })
})
it('inherits the SDK default from the bridge home resolved against the agent directory', () => {
  const w = world()
  const agent = join(w.home, 'agent')
  writeJsonAtomic(join(w.home, 'supervisor.json'), { agent_dir: agent, env: { TALOS_APP_HOME: 'bridge' } })
  const bridgeConfig = join(agent, 'bridge', 'config.json')
  for (const enabled of [true, false]) {
    writeJsonAtomic(bridgeConfig, { sdk_default: enabled })
    writeJsonAtomic(join(w.home, 'config.json'), { sdk_default: !enabled })
    expect(readSupervisorConfig(w.home, w.home)).toHaveProperty('runtime', enabled ? 'sdk' : 'cli')
  }
})

it.each([
  ['project', 'plan', [], 'plan'],
  ['project', 'plan', ['--setting-sources=user'], 'default'],
  ['user', 'bypassPermissions', [], 'bypassPermissions'],
  ['flag', 'bypassPermissions', ['--permission-mode=bypassPermissions'], 'bypassPermissions'],
  ['flag', 'bypassPermissions', ['--permission-mode=bypassPermissions', '--restricted'], 'default'],
] as const)('starts Main with the permission mode from %s (%s, %j)', async (source, mode, args, expected) => {
  const w = world()
  const agent = join(w.home, 'agent')
  mkdirSync(agent)
  w.cfg.agent_dir = agent
  w.cfg.args = [...args]
  if (source !== 'flag') {
    const settings = join(source === 'user' ? w.home : agent, '.claude')
    mkdirSync(settings)
    writeJsonAtomic(join(settings, 'settings.json'), { permissions: { defaultMode: mode } })
  }
  w.save()
  await w.host.attachOrStart(true)
  const { options } = w.sdk.last()
  expect(options.permissionMode).toBe(expected)
  expect(options.allowDangerouslySkipPermissions === true).toBe(expected === 'bypassPermissions')
  await w.host.stop({ quiet: true })
})

// Main's pane had the owner's user-scope servers and claude.ai connectors; the SDK child skips both under --strict-mcp-config.
const mcpScopeWorld = (
  opts: { claudeJson?: unknown | string; mcpJson?: boolean; approved?: string[]; projectServers?: string[] } = {},
) => {
  const w = world()
  if (opts.claudeJson !== undefined || opts.approved)
    writeFileSync(
      join(w.home, '.claude.json'),
      typeof opts.claudeJson === 'string'
        ? opts.claudeJson
        : JSON.stringify({
            mcpServers: {
              'talos-browser': { command: '/home/alex/bin/browser-mcp' },
              blender: { command: '/home/alex/bin/blender-mcp' },
            },
            projects: { [w.home]: { enabledMcpjsonServers: opts.approved ?? [] } },
            ...(opts.claudeJson as object | undefined),
          }),
    )
  if (opts.mcpJson !== false)
    writeFileSync(
      join(w.home, '.mcp.json'),
      JSON.stringify({
        mcpServers: Object.fromEntries(
          (opts.projectServers ?? ['approved', 'stranger']).map((n) => [n, { command: `/home/alex/${n}` }]),
        ),
      }),
    )
  return w
}
const disabledOf = (o: Options): string[] => {
  const s = typeof o.settings === 'string' ? (JSON.parse(o.settings) as { disabledMcpjsonServers?: string[] }) : {}
  return s.disabledMcpjsonServers ?? []
}

it('Main is not strict, so user-scope servers and claude.ai connectors load as in its pane', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(false)
  expect(o.mcpServers?.['talos-app']).toBeDefined()
  expect(w.host.status().note).toBeUndefined()
  expect(w.audit).toContain('main_mcp_scope')
})

it('Main switches off a project server the owner did not approve, and leaves an approved one on', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(disabledOf(o)).toEqual(['stranger'])
  expect(disabledOf(o)).not.toContain('approved')
})

it('Main with no global config switches off every project server and has no user servers to add', async () => {
  const w = mcpScopeWorld()
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(false)
  expect(disabledOf(o).sort()).toEqual(['approved', 'stranger'])
})

it('Main stays strict (Talos servers only) when the global config exists but cannot be read', async () => {
  const w = mcpScopeWorld({ claudeJson: '{ not json' })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(true)
  expect(disabledOf(o)).toEqual([])
  expect(w.host.status()).toMatchObject({
    phase: 'running',
    note: expect.stringContaining('your Claude connectors and the servers you added'),
  })
  expect(w.audit).toContain('main_mcp_scope_strict')
})

it('Main warns about missing connections when it cannot locate the project repository', async () => {
  const w = mcpScopeWorld()
  w.cfg.args.push('--setting-sources=user')
  w.save()
  writeFileSync(join(w.home, '.git'), 'gitdir: missing')
  await w.host.attachOrStart(true)
  expect(w.host.status()).toMatchObject({
    phase: 'running',
    note: expect.stringContaining('your Claude connectors and the servers you added'),
  })
})

it('Main switches off a project server that shares its name with a user-scope server (the project one wins in Claude Code)', async () => {
  const w = mcpScopeWorld({ approved: ['approved'], projectServers: ['approved', 'blender'] })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(disabledOf(o)).toEqual(['blender'])
})

it('Main takes approvals from the config in CLAUDE_CONFIG_DIR, not from ~/.claude.json', async () => {
  const w = mcpScopeWorld({ approved: ['stranger'] }) // ~/.claude.json approves "stranger" only
  const dir = join(w.home, 'cfg')
  mkdirSync(dir)
  writeFileSync(
    join(dir, '.claude.json'),
    JSON.stringify({ projects: { [w.home]: { enabledMcpjsonServers: ['approved'] } } }),
  )
  ;(w.cfg as Record<string, unknown>).env = { CLAUDE_CONFIG_DIR: dir }
  w.save()
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(false)
  expect(disabledOf(o)).toEqual(['stranger'])
})

it('Main keeps every key of its own settings when it adds the disabled servers', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  const own = {
    permissions: { allow: ['Bash(ls:*)'], deny: ['Read(./secret)'], defaultMode: 'default' },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/home/alex/hook.sh' }] }] },
    disabledMcpjsonServers: ['already'],
  }
  w.cfg.args.push('--settings', JSON.stringify(own))
  w.save()
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  const got = JSON.parse(o.settings as string) as typeof own
  expect(got.permissions).toEqual(own.permissions)
  expect(got.hooks).toEqual(own.hooks)
  expect(got.disabledMcpjsonServers.sort()).toEqual(['already', 'stranger'])
})

it('Main always switches off a project talos-app, approved or not: the SDK’s in-process server must win', async () => {
  const w = mcpScopeWorld({ approved: ['approved', 'talos-app'], projectServers: ['talos-app', 'approved'] })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(false)
  expect(disabledOf(o)).toEqual(['talos-app'])
  expect(o.mcpServers?.['talos-app']).toBeDefined()
})

it('Main starts strict, and the audit names the file, when its --settings file is not JSON', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  writeFileSync(join(w.home, 'main-settings.txt'), 'not json "apiKeyHelper":"/bin/echo talos-fake-key"')
  w.cfg.args.push('--settings', 'main-settings.txt')
  w.save()
  await w.host.attachOrStart(true)
  expect(w.host.status().phase).not.toBe('stopped')
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(true)
  expect(w.host.status()).toMatchObject({
    phase: 'running',
    note: expect.stringContaining('your Claude connectors and the servers you added'),
  })
  expect(w.audit).toContain('main_mcp_scope_strict')
  const why = w.auditFields.find((f) => f.event === 'main_mcp_scope_strict')?.why ?? ''
  expect(why).toContain('main-settings.txt')
  expect(JSON.stringify(w.auditFields)).not.toContain('talos-fake-key')
})

it('Main stays strict even with nothing to switch off when a settings source is not JSON', async () => {
  const w = mcpScopeWorld({ approved: ['approved'], projectServers: ['approved'] })
  writeFileSync(join(w.home, 'main-settings.txt'), '{ "permissions": ')
  w.cfg.args.push('--settings', 'main-settings.txt')
  w.save()
  await w.host.attachOrStart(true)
  expect((w.sdk.last().options as Options).strictMcpConfig).toBe(true)
  expect(w.audit).toContain('main_mcp_scope_strict')
})

it('Main starts strict, naming the file, when the project settings.local.json is not JSON', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  mkdirSync(join(w.home, '.claude'), { recursive: true })
  writeFileSync(join(w.home, '.claude', 'settings.local.json'), '{ "apiKeyHelper": "/bin/echo talos-fake-key" ')
  await w.host.attachOrStart(true)
  expect((w.sdk.last().options as Options).strictMcpConfig).toBe(true)
  expect(w.auditFields.find((f) => f.event === 'main_mcp_scope_strict')?.why).toContain('settings.local.json')
})

it('Main still refuses to start on a real billing key in a settings file that is valid JSON', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  writeFileSync(join(w.home, 'main-settings.json'), JSON.stringify({ apiKeyHelper: '/bin/echo talos-fake-key' }))
  w.cfg.args.push('--settings', 'main-settings.json')
  w.save()
  await w.host.attachOrStart(true)
  expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  expect(w.sdk.children).toHaveLength(0)
})

it('Main stays strict when the extra lock already put --strict-mcp-config in its launch', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  w.cfg.args.push('--strict-mcp-config')
  w.save()
  await w.host.attachOrStart(true)
  expect(w.host.status().note).toBeUndefined()
  expect((w.sdk.last().options as Options).strictMcpConfig).toBe(true)
})

it('starts the SDK with Main settings, coalesces wakes and resumes the saved session', async () => {
  const w = world()
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(child.options).toMatchObject({
    sessionId: w.id,
    cwd: w.home,
    model: 'sonnet',
    effort: 'high',
    settingSources: ['user', 'project', 'local'],
    mcpServers: { 'talos-app': { env: { TALOS_APP_BRIDGE: '1' } } },
  })
  const spawned = await sdkSpawn(child.options)
  expect(spawned.cwd).toBe(w.home)
  expect(spawned.args.join(' ')).toMatch(/--setting-sources[= ]user,project,local( |$)/)
  expect(spawned.args).not.toContain('--rc')
  expect(spawned.args).not.toContain('--dangerously-load-development-channels')
  expect(JSON.stringify(child.options)).not.toContain('development-channels')
  expect(JSON.stringify(child.options)).not.toContain('"rc"')
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  expect(child.inputs).toHaveLength(1)
  expect(JSON.stringify(child.inputs)).toContain(MAIN_POINTER)
  raiseMainWake(w.home)
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  expect(child.inputs).toHaveLength(2)
  // Once the SDK has read that pointer, another wake must survive the current result.
  raiseMainWake(w.home)
  await w.host.tick()
  child.finishTurn()
  await flush()
  expect(child.inputs).toHaveLength(3)
  await w.host.stop({ quiet: true })
  await w.host.start()
  expect(w.sdk.last().options.resume).toBe(w.id)
  await w.host.stop()
})
it('continues three cut turns and refuses the fourth while preserving crash backoff', async () => {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  for (const [i, delay] of [2, 5, 15, 30, 60].entries()) {
    w.sdk.last().exit(1)
    await flush()
    await w.advance(delay - 1)
    expect(w.sdk.children).toHaveLength(i + 1)
    await w.advance(1)
    await flush()
    if (i < 3) expect(JSON.stringify(w.sdk.last().inputs)).toContain('Continue where you left off.')
    else expect(w.sdk.last().inputs).toHaveLength(0)
  }
  expect(w.audit.filter((e) => e === 'main_continuation_refused')).toHaveLength(1)
  w.sdk.last().exit(1)
  await flush()
  expect(w.host.status().stopReason).toBe('crash_loop')
})
it('a pending request prevents continuation', async () => {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  w.pending()
  w.sdk.last().exit(1)
  await flush()
  await w.advance(2)
  expect(w.sdk.last().inputs).toHaveLength(0)
  expect(w.audit).toContain('main_continuation_refused')
  await w.host.stop()
})
it('refused sign-in waits for the owner', async () => {
  const w = world(false)
  await w.host.start()
  await w.advance(3600)
  expect(w.host.status().needsYou).toBeDefined()
  expect(w.sdk.children).toHaveLength(1)
  expect(w.sdk.last().inputs).toHaveLength(0)
})

it('each start attempt has its own startId, and a stopped start keeps its id while the status is published again', async () => {
  const w = world()
  writeFileSync(join(w.home, 'selected.json'), '{"env":{"ANTHROPIC_BASE_URL":"https://example.com"}}')
  w.cfg.args.push('--managed-settings=selected.json')
  w.save()
  const seen: Array<string | undefined> = []
  w.deps.publish = (s) => seen.push(s.startId)
  await w.host.start()
  const first = w.host.status().startId
  expect(first).toBeTruthy()
  expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  await w.advance(30)
  await w.host.tick() // the 5 s republish of a stop that is still true
  expect(w.host.status().startId).toBe(first)
  await w.host.start()
  const second = w.host.status().startId
  expect(second).toBeTruthy()
  expect(second).not.toBe(first)
})

it('refuses Main before querying when its selected managed settings configure a custom endpoint', async () => {
  const w = world()
  const events: { kind: string; text?: string }[] = []
  w.deps.tell = (event) => events.push(event as { kind: string; text?: string })
  writeFileSync(join(w.home, 'selected.json'), '{"env":{"ANTHROPIC_BASE_URL":"https://example.com"}}')
  w.cfg.args.push('--managed-settings=selected.json')
  w.save()

  await w.host.start()
  expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  expect(w.sdk.children).toHaveLength(0)
  expect(events.find((e) => e.kind === 'sdk_line')?.text).toContain('managed: env.ANTHROPIC_BASE_URL')
})

it('SDK Main refused for an API key tells the owner the sentence, not the code, and publishes the account facts', async () => {
  const w = world({
    apiProvider: 'firstParty',
    subscriptionType: 'Claude Max',
    tokenSource: 'claude.ai',
    apiKeySource: 'ANTHROPIC_API_KEY',
  })
  const events: unknown[] = []
  const published: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  w.deps.publish = (_s, x) => published.push(x)
  await w.host.start()
  const sentence = events.find((e) => (e as { kind: string }).kind === 'sdk_line') as { text: string }
  expect(sentence.text).toContain("is using an API key, so Talos won't start")
  expect(JSON.stringify(events)).not.toContain('an API key is in use')
  expect(published.at(-1)).toMatchObject({ account: { plan_label: null, problem_code: 'an API key is in use' } })
  await w.host.stop()
})

it('waits for an idle turn when switching in either direction and keeps the conversation', async () => {
  const w = world()
  w.cfg.main.runtime = 'cli'
  w.cfg.args = []
  w.cfg.session.conversation_seen = true
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  await w.advance(10)
  await main.tick()
  expect(main.status().phase).toBe('running')
  w.pane.rows = [...READY, 'esc to interrupt']
  w.cfg.main.runtime = 'sdk'
  w.save()
  await main.tick()
  expect(w.sdk.children).toHaveLength(0)
  w.pane.rows = READY
  await main.tick()
  await w.advance(6)
  await main.tick()
  expect(w.sdk.last().options.resume).toBe(w.id)
  raiseMainWake(w.home)
  await main.tick()
  w.cfg.main.runtime = 'cli'
  w.save()
  await main.tick()
  expect(w.sdk.last().closed).toBe(false)
  w.sdk.last().finishTurn()
  await flush()
  await main.tick()
  expect(w.sdk.last().closed).toBe(true)
  expect(w.pane.launches.at(-1)?.launch.argv).toContain(`--resume=${w.id}`)
  await main.stop()
  await w.advance(6)
  await main.tick()
})
it('accepts restart_main through the supervisor actor while using the SDK', async () => {
  const w = world()
  await w.host.start()
  const actor = restartActorWiring({
    home: w.home,
    userHome: w.home,
    audit: () => {},
    main: w.host,
    host: { clientActivities: async () => null },
    stoppedFlag: join(w.home, 'supervisor-stopped'),
    readConfig: readSupervisorConfig,
    resolveClaude: () => process.execPath,
    loginEnv: { current: () => ({}) },
    extras: () => undefined,
    pinnedKey: () => undefined,
    closeBridge: async () => {},
    reviveBridge: async () => {},
  })
  writeFileSync(
    join(w.home, 'agent-request.json'),
    JSON.stringify({ v: 1, action: 'restart', control_id: 'test-restart', ts: Date.now() + 1000 }),
  )
  for (let i = 0; i < 4; i++) await actor.tick()
  expect(w.sdk.children).toHaveLength(2)
  expect(w.sdk.last().sessionId).toBe(w.id)
  await w.host.stop()
})

it(
  'init --relay-url on a home whose supervisor hosts a local-only bridge: no Main restart, and the relaunched bridge reaches the relay',
  async () => {
    const w = world()
    const login = w.deps.loginEnv
    w.deps.loginEnv = () => ({ ...login(), PATH: process.env.PATH ?? '', TALOS_APP_POLL_MS: '300' })
    const relay = await new FakeRelay({ bridgeAuth: 'off' }).start()
    expect(takeLock(w.home)).toBe(true)
    try {
      expect(await runCli(['init'], quietIo, { TALOS_APP_HOME: w.home })).toBe(0) // the first run: no relay yet
      await w.host.start()
      expect(w.host.status().phase).toBe('running')
      expect(relay.bridgeConnected).toBe(false)
      // the real supervisor publishes its status at every change (first-start-wiring.ts); this world's publish is a no-op
      writeFileSync(join(w.home, 'supervisor-status.json'), `${JSON.stringify(w.host.status())}\n`)
      const lines: string[] = []
      const io = { ...quietIo, out: (l: string) => lines.push(l) }
      expect(await runCli(['init', '--relay-url', relay.httpUrl], io, { TALOS_APP_HOME: w.home })).toBe(0)
      expect(lines.join('\n')).toContain('connects to this relay by itself')
      const until = Date.now() + t(30_000)
      while (!relay.bridgeConnected && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      expect(relay.bridgeConnected).toBe(true)
      expect(w.sdk.children).toHaveLength(1) // Main was never restarted
      expect(existsSync(join(w.home, 'agent-request.json'))).toBe(false)
    } finally {
      w.host.halt()
      await w.host.idle()
      releaseLock(w.home)
      await relay.stop()
    }
  },
  t(60_000),
)

it('init --relay-url with no supervisor running says Talos picks the relay up on its next start, and writes no request', async () => {
  const w = world()
  const lines: string[] = []
  const io = { ...quietIo, out: (l: string) => lines.push(l) }
  expect(await runCli(['init', '--relay-url', 'https://relay.example.com'], io, { TALOS_APP_HOME: w.home })).toBe(0)
  expect(existsSync(join(w.home, 'agent-request.json'))).toBe(false)
  expect(lines.join('\n')).toContain('Talos picks the relay up on its next start')
})

it('ignores a fresh status from another bridge and follows the session id reported by Main', async () => {
  const w = world()
  await w.host.start()
  w.deps.readBridgeStatus = () => ({
    pid: 42,
    mode: 'live',
    relay: { connected: true },
    updated_at: new Date(w.deps.wallMs()).toISOString(),
  })
  await w.host.tick()
  expect(w.host.status().bridgeLive).toBe(false)
  const reported = '00000000-2222-3333-4444-555555555555'
  const ids: string[] = []
  w.deps.saveSessionId = (id) => ids.push(id)
  w.sdk.last().init(reported)
  await flush()
  expect(ids).toEqual([reported])
  expect(w.host.status().sessionId).toBe(reported)
  await w.host.stop()
})

it('continues a taken owner turn after a supervisor halt, unless it finished during the drain', async () => {
  for (const finished of [false, true]) {
    const w = world()
    await w.host.start()
    const history = openHistory(join(w.home, 'history.sqlite'))
    try {
      queueMainInbound(history.db, w.home, {
        content: 'Please finish the report',
        meta: { trust: 'owner', kind: 'text' },
      })
      await w.host.tick()
      const batch = claimMainInbound(history.db)
      expect(batch.messages).toHaveLength(1)
      expect(claimMainInbound(history.db, batch.batch_id).messages).toEqual([])
    } finally {
      history.close()
    }
    w.sdk.last().assistant('I am working on that.')
    await flush()
    w.host.halt()
    expect(w.sdk.last().closed).toBe(false)
    if (finished) w.sdk.last().finishTurn()
    await w.host.idle()
    const next = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
    await next.start()
    await flush()
    expect(w.sdk.last().options.resume).toBe(w.id)
    expect(JSON.stringify(w.sdk.last().inputs).includes('Continue where you left off.')).toBe(!finished)
    await next.stop()
  }
})

it('keeps fleet-lead Main on the pane and reports an explicit SDK override', async () => {
  const w = world()
  const config = loadExampleConfig('default')
  const lead = config.threads.find((t) => t.id === config.default_thread)!
  lead.session_opts = { model: 'sonnet', idle_park_min: 30, ...lead.session_opts, fleet_lead: true }
  writeJsonAtomic(join(w.home, 'config.json'), { ...config, sdk_default: true })
  writeJsonAtomic(join(w.home, 'supervisor.json'), { agent_dir: w.home })
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'cli' })
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  expect(w.sdk.children).toHaveLength(0)
  expect(w.audit).toContain('main_sdk_fleet_lead_refused')
  await main.stop()
})

it('retries a transient initialization failure during crash restart with the next backoff', async () => {
  const w = world()
  const host = new MainSdkHost(w.deps, w.home, (options) => {
    const child = w.sdk.queryFn(options)
    if (child.index === 1)
      child.initializationResult = async () => {
        throw Error('temporary initialization failure')
      }
    return child
  })
  await host.start()
  w.sdk.last().exit(1)
  await flush()
  await w.advance(2)
  await host.tick()
  expect(host.status().phase).toBe('waiting_to_restart')
  await w.advance(4)
  await host.tick()
  expect(w.sdk.children).toHaveLength(2)
  await w.advance(1)
  await host.tick()
  expect(w.sdk.children).toHaveLength(3)
  expect(host.status().phase).toBe('running')
  await host.stop()
})

it('keeps a failed reap visible and starts only after the same group is gone', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  let gone = false
  const reaps: Array<[number, string]> = []
  const host = new MainSdkHost(
    w.deps,
    w.home,
    (options) => {
      if (w.sdk.children.length === 0)
        options.options.spawnClaudeCodeProcess?.({
          command: 'sleep',
          args: ['1'],
          env: {},
          signal: new AbortController().signal,
        })
      return w.sdk.queryFn(options)
    },
    async (pid, start) => {
      reaps.push([pid, start])
      return gone ? 'gone' : 'alive'
    },
  )
  await host.start()
  await host.stop({ quiet: true })
  expect(host.status().phase).toBe('blocked')
  expect(events).toContainEqual({ kind: 'needs_you', needs: { kind: 'start_stalled' } })
  await host.start()
  expect(w.sdk.children).toHaveLength(1)
  gone = true
  await host.start()
  expect(w.sdk.children).toHaveLength(2)
  expect(new Set(reaps.map((r) => r.join(':'))).size).toBe(1)
  await host.stop()
})

it('queues an owner delivery while the pane idle check is in flight', async () => {
  const w = world()
  w.cfg.main.runtime = 'cli'
  w.cfg.args = []
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  await w.advance(10)
  await main.tick()
  const h = openHistory(join(w.home, 'history.sqlite'))
  try {
    const channels: string[] = []
    const emit = mainEmitter(
      { mode: 'live', env: {}, store: h, paths: { home: w.home }, clock: { now: w.deps.wallMs } } as BridgeContext,
      async (n) => {
        channels.push(n.content)
      },
    )
    w.cfg.main.runtime = 'sdk'
    w.save()
    const rows = w.pane.visibleRows.bind(w.pane)
    w.pane.visibleRows = async () => {
      w.pane.visibleRows = rows
      await emit({
        content: 'arrived during switch',
        meta: { trust: 'owner', kind: 'text', message_id: 'm_switch', thread_id: 'general' },
      })
      return rows()
    }
    await main.tick()
    expect(channels).toEqual([])
    await w.advance(6)
    await main.tick()
    expect(w.sdk.children).toHaveLength(1)
    expect(claimMainInbound(h.db).messages.map((n) => n.content)).toEqual(['arrived during switch'])
  } finally {
    h.close()
    await main.stop()
  }
})

function pendingSwitch() {
  const w = world()
  w.cfg.main.runtime = 'cli'
  w.cfg.args = []
  w.save()
  return w
}
async function holdSwitch(w: ReturnType<typeof world>) {
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  await w.advance(10)
  await main.tick()
  w.pane.rows = [...READY, 'esc to interrupt']
  w.cfg.main.runtime = 'sdk'
  w.save()
  await main.tick()
  return main
}
const emitTo = (w: ReturnType<typeof world>, h: ReturnType<typeof openHistory>, channels: string[]) =>
  mainEmitter({ mode: 'live', env: {}, store: h, paths: { home: w.home } } as BridgeContext, async (n) => {
    channels.push(n.content)
  })
const owner = (content: string) => ({ content, meta: { trust: 'owner' as const, kind: 'text', thread_id: 'general' } })

it('a halt during a pending switch frees the hold, so the pane gets the next owner message', async () => {
  const w = pendingSwitch()
  const main = await holdSwitch(w)
  expect(mainSwitchPending(w.home)).toBe(true)
  main.halt()
  expect(mainSwitchPending(w.home)).toBe(false)
  const h = openHistory(join(w.home, 'history.sqlite'))
  try {
    const channels: string[] = []
    await emitTo(w, h, channels)(owner('after halt'))
    expect(channels).toEqual(['after halt'])
    expect(claimMainInbound(h.db).messages).toEqual([])
  } finally {
    h.close()
  }
})

it('a hold from a dead supervisor, or one nobody wrote again within the bound, is ignored by the bridge', async () => {
  const w = world()
  const dead = spawnSync(process.execPath, ['-e', '0']).pid
  const now = 1_000_000_000_000
  mkdirSync(join(w.home, 'run'), { recursive: true })
  const hold = (body: unknown) => writeFileSync(join(w.home, MAIN_SWITCH_FILE), JSON.stringify(body))
  hold({ pid: process.pid, at: now })
  expect(mainSwitchPending(w.home, now + MAIN_SWITCH_MAX_AGE_MS)).toBe(true)
  expect(mainSwitchPending(w.home, now + MAIN_SWITCH_MAX_AGE_MS + 1)).toBe(false)
  hold({ pid: dead, at: now })
  expect(mainSwitchPending(w.home, now)).toBe(false)
  writeFileSync(join(w.home, MAIN_SWITCH_FILE), 'queue')
  expect(mainSwitchPending(w.home, now, false)).toBe(false) // the app's word means nothing off a Mac
  hold({ pid: process.pid })
  expect(mainSwitchPending(w.home, now)).toBe(false)
  // the emitter follows the same rule: a stale hold no longer takes Main's messages off the channel
  hold({ pid: dead, at: Date.now() })
  const h = openHistory(join(w.home, 'history.sqlite'))
  try {
    const channels: string[] = []
    await emitTo(w, h, channels)(owner('not held'))
    expect(channels).toEqual(['not held'])
  } finally {
    h.close()
  }
})

it('a switch that still waits writes its hold again before the bridge would drop it', async () => {
  const w = pendingSwitch()
  const main = await holdSwitch(w)
  const at = () => JSON.parse(readFileSync(join(w.home, MAIN_SWITCH_FILE), 'utf8')).at as number
  writeFileSync(join(w.home, MAIN_SWITCH_FILE), JSON.stringify({ pid: process.pid, at: 1 }))
  await w.advance(MAIN_SWITCH_REFRESH_MS / 1000 + 1)
  await main.tick()
  expect(at()).toBeGreaterThan(1)
  expect(mainSwitchPending(w.home)).toBe(true)
  await main.stop()
})

async function haltMidTurn(w: ReturnType<typeof world>) {
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true)
  w.host.halt()
  await w.host.idle()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true)
}
const continued = (w: ReturnType<typeof world>) =>
  w.sdk.children.some((c) => JSON.stringify(c.inputs).includes('Continue where you left off.'))

it('a turn cut by a halt is not continued after Main ran on the pane and later switched to the SDK', async () => {
  const w = world()
  await haltMidTurn(w)
  w.cfg.main.runtime = 'cli'
  w.cfg.args = []
  w.cfg.session.conversation_seen = true
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  await w.advance(10)
  await main.tick()
  w.cfg.main.runtime = 'sdk'
  w.save()
  await main.tick()
  await w.advance(6)
  await main.tick()
  const launched = w.sdk.children.length
  expect(launched).toBeGreaterThan(1)
  expect(w.sdk.last().options.resume).toBe(w.id)
  expect(continued(w)).toBe(false)
  await main.stop()
})

it('a cut-turn marker is also cleared when Main is started on the pane by hand', async () => {
  const w = world()
  await haltMidTurn(w)
  w.cfg.main.runtime = 'cli'
  w.cfg.args = []
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.start()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  await main.stop()
})

for (const [waitS, expected] of [
  [60, true],
  [6 * 60, false],
] as const) {
  it(`a cut-turn marker ${waitS} s old ${expected ? 'still continues' : 'is past the continuation window and ignored'}`, async () => {
    const w = world()
    await haltMidTurn(w)
    await w.advance(waitS)
    const next = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
    await next.start()
    await flush()
    expect(continued(w)).toBe(expected)
    await next.stop()
  })
}

it('a turn that streams for six minutes is still continued after a halt', async () => {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  for (let i = 0; i < 6; i++) {
    await w.advance(60)
    w.sdk.last().assistant('still working')
    await flush()
  }
  w.host.halt()
  await w.host.idle()
  const next = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await next.start()
  await flush()
  expect(continued(w)).toBe(true)
  await next.stop()
})

it('an owner Stop with no pane leaves the cut-turn marker, and an adopted pane clears it', async () => {
  const w = world()
  await haltMidTurn(w)
  w.cfg.main.runtime = 'cli'
  w.cfg.args = []
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(false)
  expect(main.status().panePid).toBeNull()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true)
  await main.attachOrStart(true)
  expect(main.status().panePid).not.toBeNull()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  // the pane outlives this supervisor; a new one adopts it, while the config now asks for the SDK
  main.halt()
  writeFileSync(join(w.home, MAIN_TURN_FILE), JSON.stringify({ session: w.id, times: [], at: w.deps.wallMs() }))
  w.cfg.main.runtime = 'sdk'
  w.save()
  w.pane.attached = w.pane.pid
  const adopter = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await adopter.attachOrStart(true)
  expect(adopter.status().panePid).not.toBeNull()
  expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  expect(w.sdk.children).toHaveLength(1)
  await adopter.stop()
})

it('writes the hold again once the pane is idle, before the pane is stopped', async () => {
  const w = pendingSwitch()
  const main = await holdSwitch(w)
  const holdAt = () => JSON.parse(readFileSync(join(w.home, MAIN_SWITCH_FILE), 'utf8')).at as number
  writeFileSync(join(w.home, MAIN_SWITCH_FILE), JSON.stringify({ pid: process.pid, at: 1 }))
  const seen: number[] = []
  const cli = (main as unknown as { cli: { stop: (o?: object) => Promise<void> } }).cli
  const stop = cli.stop.bind(cli)
  cli.stop = async (o) => {
    if (existsSync(join(w.home, MAIN_SWITCH_FILE))) seen.push(holdAt())
    return stop(o)
  }
  w.pane.rows = READY
  await main.tick()
  expect(seen).toHaveLength(1)
  expect(seen[0]).toBeGreaterThan(1)
  await main.stop()
})

it('pages Main’s SDK turn through the trace service without any SDK worker', async () => {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  w.sdk.last().assistant('The file is ready.')
  w.sdk.last().finishTurn()
  await flush()
  const service = threadTraceService(w.home, w.deps.wallMs)
  expect(service.available).toBe(true)
  const page = service.page({ thread_id: 'main', after_seq: 0, limit: 8 } as never)
  expect(page.events.map((e) => e.kind)).toEqual(['session_init', 'assistant_message', 'turn_result'])
  expect(page.events[1]?.text).toBe('The file is ready.')
  await w.host.stop()
})

it('raises one stuck notice when a running stream falls silent and clears it on progress', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  await w.advance(MAIN_RESTART.model_stall_blank_s - 1)
  expect(w.host.status().needsYou).toBeUndefined()
  await w.advance(1)
  await w.advance(1)
  expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
  expect(events).toHaveLength(1)
  w.sdk.last().assistant('Working')
  await flush()
  expect(w.host.status().needsYou).toBeUndefined()
  await w.advance(MAIN_RESTART.model_stall_s)
  expect(events).toHaveLength(2)
  w.sdk.last().finishTurn()
  await flush()
  await w.advance(MAIN_RESTART.model_stall_s)
  expect(w.host.status().needsYou).toBeUndefined()
  await w.host.stop()
})

const retry = (status: number | null, n = 1) => ({
  type: 'system',
  subtype: 'api_retry',
  attempt: n,
  max_retries: 10,
  retry_delay_ms: 500,
  error_status: status,
  error: 'unknown',
  uuid: `00000000-0000-4000-8000-00000000000${n}`,
  session_id: '11111111-2222-3333-4444-555555555555',
})

it('a connection failure the SDK retries is published as Claude unreachable, noticed once after 60 s, and clears when Claude answers (#1786)', async () => {
  const w = world()
  const published: Array<boolean | undefined> = []
  const events: Array<{ kind: string; text?: string }> = []
  w.deps.publish = (_s, x) => published.push(x?.apiUnreachable)
  w.deps.tell = (e) => events.push(e as never)
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  // an HTTP status (an overload) is the server answering: not "unreachable"
  w.sdk.last().say(retry(529))
  await flush()
  expect(published.at(-1)).not.toBe(true)
  w.sdk.last().say(retry(null, 2))
  await flush()
  expect(published.at(-1)).toBe(true)
  const t0 = w.deps.now()
  w.advanceTo(t0 + 59)
  await w.host.tick()
  expect(events.filter((e) => e.kind === 'sdk_line')).toHaveLength(0)
  w.advanceTo(t0 + 61)
  await w.host.tick()
  w.advanceTo(t0 + 600)
  await w.host.tick()
  const lines = events.filter((e) => e.kind === 'sdk_line')
  expect(lines).toHaveLength(1)
  expect(lines[0]?.text).toMatch(/reach Claude/)
  expect(lines[0]?.text).not.toMatch(/busy/i)
  // the cause is known, so no second "not answering" notice rides on it
  expect(w.host.status().needsYou).toBeUndefined()
  w.sdk.last().assistant('Back')
  await flush()
  expect(published.at(-1)).toBe(false)
  await w.host.stop()
})

it('keeps republishing Claude unreachable while the outage lasts, so run/main-state stays fresh, and stops when Claude answers (#1786)', async () => {
  const w = world()
  const stamps: number[] = []
  const flags: Array<boolean | undefined> = []
  w.deps.publish = (_s, x) => {
    stamps.push(w.deps.now())
    flags.push(x?.apiUnreachable)
  }
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  w.sdk.last().say(retry(null))
  await flush()
  const t0 = w.deps.now()
  // health drops run/main-state after 15 s: a publish must have happened within that window at each look
  let s = 0
  for (const at of [30, 90]) {
    for (; s < at; s++) {
      w.advanceTo(t0 + s + 1)
      await w.host.tick()
    }
    expect(w.deps.now() - (stamps.at(-1) ?? 0)).toBeLessThan(15)
    expect(flags.at(-1)).toBe(true)
  }
  w.sdk.last().assistant('Back')
  await flush()
  expect(flags.at(-1)).toBe(false)
  const after = stamps.length
  w.advanceTo(w.deps.now() + 60)
  await w.host.tick()
  w.advanceTo(w.deps.now() + 60)
  await w.host.tick()
  expect(stamps.length).toBe(after)
  await w.host.stop()
})

// #1898: the SDK reports a dropped connect late, so Main checks the API host itself once a turn has been silent for a while.
type Tried = Array<{ host: string; port: number; tls: boolean }>
async function silentTurn(answers: boolean[], env?: Record<string, string>) {
  const w = world()
  if (env) {
    ;(w.cfg as Record<string, unknown>).env = env
    w.save()
  }
  const tried: Tried = []
  const published: Array<boolean | undefined> = []
  const events: Array<{ kind: string; text?: string }> = []
  w.deps.publish = (_s, x) => published.push(x?.apiUnreachable)
  w.deps.tell = (e) => events.push(e as never)
  // a test may set `hold.next` to make the following connect wait for it
  const hold: { next?: () => Promise<boolean> } = {}
  w.deps.reachConnect = async (target) => {
    tried.push(target)
    return hold.next ? hold.next() : (answers.shift() ?? false)
  }
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  return { w, tried, published, events, hold, t0: w.deps.now() }
}
const tickAt = async (w: ReturnType<typeof world>, at: number) => {
  w.advanceTo(at)
  await w.host.tick()
  await flush()
}

it('marks Claude unreachable after two failed connect checks in a row, 8 s and 11 s into the silence, and clears it on the first output (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurn([false, false])
  await tickAt(w, t0 + 7)
  expect(tried).toHaveLength(0)
  await tickAt(w, t0 + 8)
  expect(tried).toEqual([{ host: 'api.anthropic.com', port: 443, tls: true }])
  // one failure is not enough: a slow link or the moment after a wake would flicker
  expect(published).not.toContain(true)
  await tickAt(w, t0 + 10)
  expect(tried).toHaveLength(1)
  await tickAt(w, t0 + 11)
  expect(tried).toHaveLength(2)
  expect(published.at(-1)).toBe(true)
  w.sdk.last().assistant('Back')
  await flush()
  expect(published.at(-1)).toBe(false)
  await w.host.stop()
})

// #2072: a blocked send must read "Can't reach Claude" within about 21 s at the relay, so the bridge marks by 20 s at the latest.
it('a turn whose connect always fails is marked unreachable by 20 s of silence, one that connects is never marked (#2072)', async () => {
  const bad = await silentTurn([])
  for (let at = 1; at <= 20; at++) await tickAt(bad.w, bad.t0 + at)
  expect(bad.published.at(-1)).toBe(true)
  await bad.w.host.stop()
  const good = await silentTurn(Array(50).fill(true))
  for (let at = 1; at <= 120; at++) await tickAt(good.w, good.t0 + at)
  expect(good.tried.length).toBeGreaterThan(0)
  expect(good.published).not.toContain(true)
  await good.w.host.stop()
})

// #2072: the time budget itself. A dropped TCP connect does not fail at once: it hangs until the check's own time limit (the
// `timeoutMs` the probe passes), so the mark can only come as fast as the constants allow. The fake connect here answers false
// only when the fake clock reaches that limit, which the instant-failing fake above never exercises.
it('a connect that hangs until its time limit still marks unreachable by 19 s of silence (#2072)', async () => {
  const { w, published, t0 } = await silentTurn([])
  const pending: Array<{ due: number; done: (ok: boolean) => void }> = []
  w.deps.reachConnect = (_target, timeoutMs) =>
    new Promise<boolean>((done) => pending.push({ due: w.deps.now() + timeoutMs / 1000, done }))
  let markedAt: number | undefined
  for (let at = 1; at <= 40 && markedAt === undefined; at++) {
    w.advanceTo(t0 + at)
    for (const p of pending.filter((x) => x.due <= w.deps.now())) {
      pending.splice(pending.indexOf(p), 1)
      p.done(false)
    }
    await w.host.tick()
    await flush()
    if (published.at(-1) === true) markedAt = at
  }
  expect(markedAt).toBeDefined()
  expect(markedAt).toBeLessThanOrEqual(19)
  await w.host.stop()
})

it('never marks unreachable when one failed check is followed by a success (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurn([false, true])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 20)
  await tickAt(w, t0 + 300)
  expect(tried).toHaveLength(2)
  expect(published).not.toContain(true)
  await w.host.stop()
})

it('never marks unreachable while the connect check succeeds, even after ten minutes of silence (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurn([true])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 615)
  expect(tried).toHaveLength(1)
  expect(published).not.toContain(true)
  await w.host.stop()
})

it('rechecks every 10 s once marked, and clears the mark when a connect succeeds (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurn([false, false, false, true])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 20)
  expect(published.at(-1)).toBe(true)
  await tickAt(w, t0 + 29)
  expect(tried).toHaveLength(2)
  await tickAt(w, t0 + 30)
  expect(tried).toHaveLength(3)
  expect(published.at(-1)).toBe(true)
  await tickAt(w, t0 + 40)
  expect(tried).toHaveLength(4)
  expect(published.at(-1)).toBe(false)
  await tickAt(w, t0 + 200)
  expect(tried).toHaveLength(4)
  await w.host.stop()
})

it('a successful connect check leaves a mark the SDK set from its own retry (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurn([true])
  w.sdk.last().say(retry(null))
  await flush()
  expect(published.at(-1)).toBe(true)
  await tickAt(w, t0 + 15)
  expect(tried).toHaveLength(1)
  expect(published.at(-1)).toBe(true)
  expect(published.slice(published.indexOf(true))).not.toContain(false)
  await w.host.stop()
})

it('a mark the connect check made goes when the turn ends without output (#1898)', async () => {
  const { w, published, t0 } = await silentTurn([false, false])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 20)
  expect(published.at(-1)).toBe(true)
  w.sdk.last().exit(1)
  await flush()
  await tickAt(w, t0 + 21)
  expect(published.at(-1)).toBe(false)
  await w.host.stop()
})

// #1786 (b): an outage has nothing for the owner to do, so it raises no Needs-you item; a real stuck does, and clears when Main answers.
// A subagent's output ends a mark in api() but is not Main's own output, so it leaves the stuck clock's last event where it was.
const subagentSays = (w: ReturnType<typeof world>) =>
  w.sdk.last().say({
    type: 'assistant',
    parent_tool_use_id: 'toolu_sub',
    message: { role: 'assistant', content: [{ type: 'text', text: 'from a subagent' }] },
  } as never)
const quietLoop = async (w: ReturnType<typeof world>, from: number, to: number, step = 5) => {
  for (let at = from; at <= to; at += step) await tickAt(w, at)
}

it('raises no stuck for a whole outage, however long, while Claude is unreachable (#1786)', async () => {
  const { w, events, t0 } = await silentTurn([])
  w.sdk.last().say(retry(null)) // Main's own connection error: only that source holds stuck back (#2022)
  await flush()
  await quietLoop(w, t0 + 5, t0 + 600)
  expect(w.host.status().needsYou).toBeUndefined()
  expect(events.filter((e) => e.kind === 'needs_you')).toHaveLength(0)
  await w.host.stop()
})

it('starts a fresh stuck clock when the outage clears, so recovery never raises stuck at once (#1786)', async () => {
  // Main's own connection error from the start, ended by Claude's output at 230 s (a connect check only takes back its own mark)
  const { w, published, events, t0 } = await silentTurn(Array(50).fill(true))
  w.sdk.last().say(retry(null))
  await flush()
  await quietLoop(w, t0 + 5, t0 + 225)
  expect(published.at(-1)).toBe(true)
  w.advanceTo(t0 + 230)
  subagentSays(w)
  await flush()
  await tickAt(w, t0 + 230)
  expect(published.at(-1)).toBe(false)
  // the turn is 230 s old and silent, but the clock restarted at the clear: the blank-stage limit counts from there
  await quietLoop(w, t0 + 231, t0 + 230 + MAIN_RESTART.model_stall_blank_s - 2, 1)
  expect(w.host.status().needsYou).toBeUndefined()
  // (the tick after the clear is where the clock restarts)
  await tickAt(w, t0 + 230 + MAIN_RESTART.model_stall_blank_s + 2)
  // a real stuck: the API is reachable and Main stayed silent past the limit
  expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
  expect(events.filter((e) => e.kind === 'needs_you')).toHaveLength(1)
  await w.host.stop()
})

it('withdraws a stuck raised just before the API was marked unreachable (#1786)', async () => {
  const { w, t0 } = await silentTurn([true])
  await quietLoop(w, t0 + 5, t0 + MAIN_RESTART.model_stall_blank_s + 1)
  expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
  const seen: unknown[] = []
  w.deps.publish = (s, x) => seen.push({ stuck: s.needsYou?.kind === 'stuck', down: x?.apiUnreachable })
  w.sdk.last().say(retry(null))
  await flush()
  // at once, in the same publish that says unreachable: no tick in between
  expect(w.host.status().needsYou).toBeUndefined()
  expect(seen.at(-1)).toEqual({ stuck: false, down: true })
  await w.host.stop()
})

it('a probe-only unreachable mark does not withdraw a stuck; one Main reported itself does (#2022)', async () => {
  // probe only: the connect check fails twice (marks at about 20 s), Main's own connection never errors
  const p = await silentTurn([false, false])
  await quietLoop(p.w, p.t0 + 5, p.t0 + MAIN_RESTART.model_stall_blank_s + 1)
  expect(p.published.at(-1)).toBe(true) // the label shows
  expect(p.w.host.status().needsYou).toEqual({ kind: 'stuck' }) // and stuck raised on its normal timer
  const seen: Array<{ stuck: boolean; down?: boolean; source?: string }> = []
  p.w.deps.publish = (s, x) =>
    seen.push({ stuck: s.needsYou?.kind === 'stuck', down: x?.apiUnreachable, source: x?.apiSource })
  await tickAt(p.w, p.w.deps.now() + 5) // a republish while the probe mark is up
  expect(p.w.host.status().needsYou).toEqual({ kind: 'stuck' })
  expect(seen.at(-1)).toEqual({ stuck: true, down: true, source: 'probe' })
  await p.w.host.stop()

  // Main's own api_retry connection error: the stuck is withdrawn in the same publish (the #1786(b) behaviour)
  const m = await silentTurn([true])
  await quietLoop(m.w, m.t0 + 5, m.t0 + MAIN_RESTART.model_stall_blank_s + 1)
  expect(m.w.host.status().needsYou).toEqual({ kind: 'stuck' })
  const seenM: Array<{ stuck: boolean; down?: boolean; source?: string }> = []
  m.w.deps.publish = (s, x) =>
    seenM.push({ stuck: s.needsYou?.kind === 'stuck', down: x?.apiUnreachable, source: x?.apiSource })
  m.w.sdk.last().say(retry(null))
  await flush()
  expect(m.w.host.status().needsYou).toBeUndefined()
  expect(seenM.at(-1)).toEqual({ stuck: false, down: true, source: 'main' })
  await m.w.host.stop()
})

it('a stuck raised under a connect-check mark is withdrawn at once when Main reports its own connection error (#2022)', async () => {
  const { w, t0, file, probeMark } = await probedTurn()
  await probeMark()
  await tickAt(w, t0 + MAIN_RESTART.model_stall_blank_s)
  expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
  expect(apiSourceOf(file())).toBe('probe')
  w.sdk.last().say(retry(null)) // the source becomes Main
  await flush()
  expect(w.host.status().needsYou).toBeUndefined() // publish() withdraws it in the same step
  expect(apiSourceOf(file())).toBe('main')
  await tickAt(w, t0 + MAIN_RESTART.model_stall_blank_s + 60)
  expect(w.host.status().needsYou).toBeUndefined() // and stalled() now holds
  await w.host.stop()
})

it('the SDK host publishes its stuck with extras.sdkStuck, and not otherwise (#1786)', async () => {
  const { w, t0 } = await silentTurn([true])
  const seen: Array<boolean | undefined> = []
  w.deps.publish = (s, x) => seen.push(s.needsYou?.kind === 'stuck' ? x?.sdkStuck : undefined)
  await quietLoop(w, t0 + 5, t0 + MAIN_RESTART.model_stall_blank_s + 6)
  expect(seen.filter((v) => v !== undefined)).not.toHaveLength(0)
  expect(seen.filter((v) => v !== undefined)).toEqual(seen.filter((v) => v === true))
  await w.host.stop()
})

it('republishes a stuck every few seconds so a reader can tell it is current, and clears on output (#1786)', async () => {
  const { w, t0 } = await silentTurn([true])
  const stamps: number[] = []
  w.deps.publish = (s) => {
    if (s.needsYou?.kind === 'stuck') stamps.push(w.deps.now())
  }
  await quietLoop(w, t0 + 5, t0 + MAIN_RESTART.model_stall_blank_s + 1)
  const raised = w.deps.now()
  await quietLoop(w, raised + 1, raised + 120, 1)
  expect(stamps.length).toBeGreaterThan(10)
  for (let i = 1; i < stamps.length; i++) expect((stamps[i] ?? 0) - (stamps[i - 1] ?? 0)).toBeLessThanOrEqual(5)
  w.sdk.last().assistant('Back')
  await flush()
  expect(w.host.status().needsYou).toBeUndefined()
  await w.host.stop()
})

it('checks the proxy host when HTTPS_PROXY is set (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurn([false, false], {
    HTTPS_PROXY: 'http://proxy.example.test:3128',
  })
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 20)
  expect(tried).toEqual(Array(2).fill({ host: 'proxy.example.test', port: 3128, tls: false }))
  expect(published.at(-1)).toBe(true)
  await w.host.stop()
})

// Main also loads the settings files and Claude Code applies their `env` block: a proxy set there is the route Main takes (#1898).
const userSettings = (w: ReturnType<typeof world>, text: string) => {
  mkdirSync(join(w.home, '.claude'), { recursive: true })
  writeFileSync(join(w.home, '.claude', 'settings.json'), text)
}
async function silentTurnWithSettings(text: string, answers: boolean[]) {
  const w = world()
  userSettings(w, text)
  const tried: Tried = []
  const published: Array<boolean | undefined> = []
  w.deps.publish = (_s, x) => published.push(x?.apiUnreachable)
  w.deps.reachConnect = async (target) => {
    tried.push(target)
    return answers.shift() ?? false
  }
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  return { w, tried, published, t0: w.deps.now() }
}

it('checks the proxy named only in a settings file env block, not the direct host (#1898)', async () => {
  const text = JSON.stringify({ env: { HTTPS_PROXY: 'http://settings-proxy.example.test:8080' } })
  const { w, tried, published, t0 } = await silentTurnWithSettings(text, [false, false])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 20)
  expect(tried).toEqual(Array(2).fill({ host: 'settings-proxy.example.test', port: 8080, tls: false }))
  expect(published.at(-1)).toBe(true)
  await w.host.stop()
})

it('makes no connect check when a settings file Main loads cannot be read (#1898)', async () => {
  const { w, tried, published, t0 } = await silentTurnWithSettings('{ not json', [false, false])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 100)
  expect(tried).toHaveLength(0)
  expect(published).not.toContain(true)
  await w.host.stop()
})

it('makes no connect check for a provider it cannot judge or a proxy kind it does not know (#1898)', async () => {
  const skipped: Array<Record<string, string>> = [
    { CLAUDE_CODE_USE_BEDROCK: '1' },
    { HTTPS_PROXY: 'socks5://proxy.example.test:1080' },
    { HTTP_PROXY: 'http://proxy.example.test:3128' },
  ]
  for (const env of skipped) {
    const { w, tried, published, t0 } = await silentTurn([false, false], env)
    await tickAt(w, t0 + 15)
    await tickAt(w, t0 + 100)
    expect(tried).toHaveLength(0)
    expect(published).not.toContain(true)
    await w.host.stop()
  }
})

it('makes no connect check while no turn is outstanding (#1898)', async () => {
  const w = world()
  const tried: Tried = []
  w.deps.reachConnect = async (target) => {
    tried.push(target)
    return false
  }
  await w.host.start()
  await tickAt(w, w.deps.now() + 100)
  expect(tried).toHaveLength(0)
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  w.sdk.last().finishTurn()
  await flush()
  await tickAt(w, w.deps.now() + 100)
  expect(tried).toHaveLength(0)
  await w.host.stop()
})

it("counts the 60 s owner notice from the connect check's mark, not from the SDK's later retry (#1898)", async () => {
  const { w, events, t0 } = await silentTurn([false, false, false, false, false])
  await tickAt(w, t0 + 15)
  await tickAt(w, t0 + 20)
  w.sdk.last().say(retry(null))
  await flush()
  await tickAt(w, t0 + 79)
  expect(events.filter((e) => e.kind === 'sdk_line')).toHaveLength(0)
  await tickAt(w, t0 + 81)
  const lines = events.filter((e) => e.kind === 'sdk_line')
  expect(lines).toHaveLength(1)
  expect(lines[0]?.text).toMatch(/reach Claude/)
  await w.host.stop()
})

// #2022: who said Claude is unreachable decides what the mark does. Main's own connection error is a real outage (stuck is held);
// the connect check alone may be wrong on this machine (stuck keeps its timer, and output from Claude proves it wrong).
async function probedTurn(answers: boolean[] = []) {
  const r = await silentTurn(answers)
  const extras: Array<{ apiUnreachable?: boolean; apiSource?: 'main' | 'probe' } | undefined> = []
  const was = r.w.deps.publish
  r.w.deps.publish = (st, x) => {
    was(st, x)
    extras.push(x)
  }
  /** What run/main-state would hold after the last publish. */
  const file = () => mainStateText(r.w.host.status(), extras.at(-1))
  const probeMark = async () => {
    await tickAt(r.w, r.t0 + 15)
    await tickAt(r.w, r.t0 + 20)
  }
  return { ...r, file, probeMark }
}

it('a mark only the connect check made writes api_source=probe as a third line, and the beat word is still api_unreachable (#2022)', async () => {
  const { w, file, probeMark } = await probedTurn()
  await probeMark()
  expect(file()).toBe('main=running\napi=unreachable\napi_source=probe\n')
  expect(apiSourceOf(file())).toBe('probe')
  expect(mainBeatOf(file())).toBe('api_unreachable')
  await w.host.stop()
})

it('a mark the SDK reported writes no third line (#2022)', async () => {
  const { w, file } = await probedTurn()
  w.sdk.last().say(retry(null))
  await flush()
  expect(file()).toBe('main=running\napi=unreachable\n')
  expect(apiSourceOf(file())).toBe('main')
  await w.host.stop()
})

it('a stuck notice still raises on its normal timer while only the connect check says unreachable (#2022)', async () => {
  const { w, t0, file, probeMark } = await probedTurn()
  await probeMark()
  await tickAt(w, t0 + MAIN_RESTART.model_stall_blank_s - 1)
  expect(w.host.status().needsYou).toBeUndefined()
  await tickAt(w, t0 + MAIN_RESTART.model_stall_blank_s)
  expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
  expect(apiSourceOf(file())).toBe('probe') // the label is still showing beside it
  await w.host.stop()
})

it('holds stuck back while Main itself reports the connection error, and a clear starts a fresh full timer (#2022)', async () => {
  const { w, t0, file } = await probedTurn()
  w.sdk.last().say(retry(null))
  await flush()
  await tickAt(w, t0 + MAIN_RESTART.model_stall_blank_s + 100)
  expect(w.host.status().needsYou).toBeUndefined()
  const clearedAt = t0 + MAIN_RESTART.model_stall_blank_s + 100
  subagentSays(w)
  await flush()
  expect(file()).toBe('main=running\n')
  await tickAt(w, clearedAt) // the first look after the clear is where #1786's clock restarts
  await tickAt(w, clearedAt + MAIN_RESTART.model_stall_blank_s - 1)
  expect(w.host.status().needsYou).toBeUndefined()
  await tickAt(w, clearedAt + MAIN_RESTART.model_stall_blank_s)
  expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
  await w.host.stop()
})

it('drops a connect-check mark at once when Claude answers, stops checking for the rest of the process, and says so once (#2022)', async () => {
  const { w, tried, t0, file, probeMark } = await probedTurn()
  await probeMark()
  expect(tried.length).toBeGreaterThan(0)
  w.sdk.last().assistant('Here I am')
  await flush()
  expect(file()).toBe('main=running\n')
  const seen = tried.length
  await tickAt(w, t0 + 900)
  await tickAt(w, t0 + 2000)
  expect(tried).toHaveLength(seen)
  expect(file()).toBe('main=running\n')
  w.sdk.last().assistant('Still here')
  await flush()
  await tickAt(w, t0 + 4000)
  expect(tried).toHaveLength(seen)
  expect(w.audit.filter((e) => e === 'main_reach_probe_distrusted')).toHaveLength(1)
  await w.host.stop()
})

// R1-1: only Claude's own output (a stream event, an assistant message without an error) proves the check wrong; a local tool result,
// tool progress or the result of an interrupt clears the mark but leaves the check on.
for (const [name, msg] of [
  [
    'a local tool result',
    {
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    },
  ],
  [
    'tool progress',
    {
      type: 'tool_progress',
      parent_tool_use_id: null,
      tool_use_id: 'toolu_1',
      tool_name: 'Bash',
      elapsed_time_seconds: 3,
    },
  ],
  [
    'an assistant message that carries an error',
    {
      type: 'assistant',
      parent_tool_use_id: null,
      error: 'unknown',
      message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] },
    },
  ],
] as const) {
  it(`${name} clears a connect-check mark but leaves the check on (#2022)`, async () => {
    const { w, tried, t0, file, probeMark } = await probedTurn()
    await probeMark()
    w.sdk.last().say(msg as never)
    await flush()
    expect(file()).toBe('main=running\n')
    expect(w.audit).not.toContain('main_reach_probe_distrusted')
    const seen = tried.length
    await tickAt(w, t0 + 20 + 16)
    expect(tried.length).toBeGreaterThan(seen)
    await w.host.stop()
  })
}

it('the result of an interrupt leaves the connect check on (#2022)', async () => {
  const { w, file, probeMark } = await probedTurn()
  await probeMark()
  w.sdk.last().finishTurn({ subtype: 'error_during_execution' })
  await flush()
  expect(file()).toBe('main=running\n')
  expect(w.audit).not.toContain('main_reach_probe_distrusted')
  await w.host.stop()
})

it('a stream event from Claude also switches the connect check off (#2022)', async () => {
  const { w, file, probeMark } = await probedTurn()
  await probeMark()
  w.sdk
    .last()
    .say({ type: 'stream_event', parent_tool_use_id: null, event: { delta: { type: 'text_delta' } } } as never)
  await flush()
  expect(file()).toBe('main=running\n')
  expect(w.audit.filter((e) => e === 'main_reach_probe_distrusted')).toHaveLength(1)
  await w.host.stop()
})

// R1-2: a connect already in flight when the check is switched off must not mark again, even when the output that switched it off
// was a subagent's (which does not reset the check)
it('a connect in flight when the check is switched off cannot mark again (#2022)', async () => {
  const { w, hold, t0, file, probeMark } = await probedTurn()
  await probeMark()
  let finish: (ok: boolean) => void = () => {}
  hold.next = () =>
    new Promise<boolean>((r) => {
      finish = r
    })
  await tickAt(w, t0 + 30) // the recheck is now waiting for its answer
  w.sdk.last().say({
    type: 'assistant',
    parent_tool_use_id: 'toolu_sub',
    message: { role: 'assistant', content: [{ type: 'text', text: 'from a subagent' }] },
  } as never)
  await flush()
  expect(w.audit).toContain('main_reach_probe_distrusted')
  expect(file()).toBe('main=running\n')
  finish(false)
  await flush()
  await tickAt(w, t0 + 31)
  expect(file()).toBe('main=running\n')
  await w.host.stop()
})

it('Main reporting its own error while the connect check has marked it makes the source main and holds stuck (#2022)', async () => {
  const { w, t0, file, probeMark } = await probedTurn()
  await probeMark()
  expect(apiSourceOf(file())).toBe('probe')
  w.sdk.last().say(retry(null))
  await flush()
  expect(file()).toBe('main=running\napi=unreachable\n')
  expect(apiSourceOf(file())).toBe('main')
  await tickAt(w, t0 + MAIN_RESTART.model_stall_blank_s + 100)
  expect(w.host.status().needsYou).toBeUndefined()
  await w.host.stop()
})

it('times an unseen owner message from its first delivery until Main reads it', async () => {
  const w = world()
  const db = openHistory(join(w.home, 'history.sqlite'))
  try {
    await w.host.start()
    const message = {
      content: 'hello',
      meta: { trust: 'owner', message_id: 'test', thread_id: 'general', kind: 'text' },
    }
    queueMainInbound(db.db, w.home, message, w.deps.wallMs())
    await w.host.tick()
    w.sdk.last().finishTurn()
    await flush()
    await w.advance(MAIN_RESTART.unseen_s - 1)
    queueMainInbound(db.db, w.home, message, w.deps.wallMs())
    await w.advance(1)
    expect(w.host.status().needsYou).toEqual({ kind: 'stuck' })
    const batch = claimMainInbound(db.db)
    claimMainInbound(db.db, batch.batch_id)
    await w.host.tick()
    expect(w.host.status().needsYou).toBeUndefined()
  } finally {
    db.close()
    await w.host.stop()
  }
})

it('resumes with a changed model only once the current turn ends', async () => {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  w.cfg.args = ['--model=opus']
  w.save()
  await w.host.tick()
  expect(w.sdk.children).toHaveLength(1)
  w.sdk.last().finishTurn()
  await flush()
  await w.host.tick()
  expect(w.sdk.children).toHaveLength(2)
  expect(w.sdk.last().options).toMatchObject({ model: 'opus', resume: w.id })
  await w.host.tick()
  expect(w.sdk.children).toHaveLength(2)
  await w.host.stop()
})

it('applies a fresh permission request to the running query and rechecks the settings lock', async () => {
  const w = world()
  const file = join(w.home, 'sdk-host-requests', '.main-permission')
  const settings = join(w.home, 'config.json')
  const notices: unknown[] = []
  w.deps.tell = (e) => notices.push(e)
  writeJsonAtomic(settings, { ...loadExampleConfig('default'), settings_lock: false })
  await w.host.start()
  const request = () => writeJsonAtomic(file, { v: 1, action: 'set_permission_mode', ts: w.deps.wallMs(), mode: 'ask' })
  request()
  await w.host.tick()
  await flush()
  expect(w.sdk.last().permissionModes).toEqual(['default'])
  writeJsonAtomic(settings, { ...loadExampleConfig('default'), settings_lock: true })
  request()
  await w.host.tick()
  expect(w.sdk.last().permissionModes).toEqual(['default'])
  await flush()
  expect(notices).toContainEqual({
    kind: 'sdk_line',
    text: 'Main kept its permission mode because its settings are locked or unreadable.',
  })
  expect(w.sdk.children).toHaveLength(1)
  await w.host.stop()
})

it('opens and releases a temporary Main pane at idle with the same session', async () => {
  const w = world()
  w.cfg.args = []
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  const flip = new TerminalFlip({
    home: w.home,
    clock: { now: w.deps.wallMs },
    mainSdk: () => true,
    runtime: () => null,
    setRuntime: () => {
      throw Error('owner settings changed')
    },
    audit: () => {},
  })
  await main.attachOrStart(true)
  raiseMainWake(w.home)
  await main.tick()
  expect(flip.open('main')).toBe('flipped')
  await main.tick()
  expect(w.pane.launches).toHaveLength(0)
  w.sdk.last().finishTurn()
  await flush()
  await main.tick()
  expect(w.pane.launches.at(-1)?.launch.argv).toContain(`--resume=${w.id}`)
  await w.advance(10)
  await main.tick()
  w.pane.rows = [...READY, 'esc to interrupt']
  flip.released('main')
  await main.tick()
  expect(w.sdk.children).toHaveLength(1)
  w.pane.rows = READY
  await main.tick()
  await w.advance(6)
  await main.tick()
  expect(w.sdk.children).toHaveLength(2)
  expect(w.sdk.last().options.resume).toBe(w.id)
  await main.stop()
})

it('reports a failed SDK result once in the owner’s words and keeps interruptions quiet', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  w.sdk.last().say({ type: 'result', subtype: 'success', terminal_reason: 'aborted_streaming' })
  w.sdk.last().say({ type: 'result', subtype: 'success', api_error_status: 429, errors: ['private detail'] })
  await flush()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ kind: 'sdk_line' })
  expect(JSON.stringify(events)).not.toContain('private detail')
  await w.host.stop()
})

// What Claude Code sends at a plan limit: a rejected rate_limit_event, then the turn's result with HTTP 429 (#1958).
const rejected = (resetsAtS: number) => ({
  type: 'rate_limit_event',
  rate_limit_info: { status: 'rejected', resetsAt: resetsAtS, rateLimitType: 'five_hour' },
})
const rate429 = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: 429,
  result: 'Overloaded',
  errors: [],
}
const sdkLines = (events: unknown[]) =>
  (events as { kind: string; text: string }[]).filter((e) => e.kind === 'sdk_line').map((e) => e.text)

it('Main at its plan usage limit tells which limit and when it resets, not to try again in a minute (#1958)', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  w.sdk.last().say(rejected(Math.floor(w.deps.wallMs() / 1000) + 4 * 3600))
  w.sdk.last().say(rate429)
  await flush()
  const lines = sdkLines(events)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('5-hour')
  expect(lines[0]).toContain('4 hours')
  expect(lines[0]).not.toContain('in a minute')
  await w.host.stop()
})

it('Main forgets a rejected event once its turn ended: the next plain 429 is a short pause again (#1958)', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  w.sdk.last().say(rejected(Math.floor(w.deps.wallMs() / 1000) + 4 * 3600))
  w.sdk.last().say(rate429)
  w.sdk.last().say(rate429)
  await flush()
  const lines = sdkLines(events)
  expect(lines).toHaveLength(2)
  expect(lines[0]).toContain('5-hour')
  expect(lines[1]).toContain('in a minute')
  await w.host.stop()
})

const weeklyApiError = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: 429,
  terminal_reason: 'api_error',
  result: "You've hit your weekly limit · resets 5am (UTC)",
  errors: [],
}
const weeklyRejected = (resetsAtS: number) => ({
  type: 'rate_limit_event',
  rate_limit_info: { status: 'rejected', resetsAt: resetsAtS, rateLimitType: 'seven_day', overageStatus: 'rejected' },
})

it('Main: the second message in the same limit, which brings no new event, still names the reset (#2065)', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  w.sdk.last().say(weeklyRejected(Math.floor(w.deps.wallMs() / 1000) + 3 * 86_400 + 3600))
  w.sdk.last().say(weeklyApiError)
  w.sdk.last().say(weeklyApiError)
  await flush()
  const lines = sdkLines(events)
  expect(lines).toHaveLength(2)
  for (const line of lines) {
    expect(line).toMatch(/weekly limit is reached\. It resets on \w{3} at .*, in about 3 days\./)
    expect(line).not.toContain('in a minute')
  }
  await w.host.stop()
})

it('Main: a plain 429 after a remembered limit is still a short pause, and an allowed event ends the memory (#2065)', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  w.sdk.last().say(weeklyRejected(Math.floor(w.deps.wallMs() / 1000) + 4 * 3600))
  w.sdk.last().say(weeklyApiError)
  w.sdk.last().say(rate429)
  w.sdk.last().say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day' } })
  w.sdk.last().say(weeklyApiError)
  await flush()
  const lines = sdkLines(events)
  expect(lines).toHaveLength(3)
  expect(lines[0]).toContain('weekly')
  expect(lines[1]).toContain('in a minute')
  expect(lines[2]).toContain('It resets later.')
  await w.host.stop()
})

it("Main tells the reset in the zone of the owner's config.json (#2065)", async () => {
  const w = world()
  writeFileSync(join(w.home, 'config.json'), JSON.stringify({ timezone: 'Pacific/Kiritimati' }))
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  const resetsAt = Math.floor(w.deps.wallMs() / 1000) + 4 * 3600
  w.sdk.last().say(weeklyRejected(resetsAt))
  w.sdk.last().say(weeklyApiError)
  await flush()
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Kiritimati', hour: 'numeric', minute: '2-digit' })
    .format(resetsAt * 1000)
    .replace(':00', '')
    .replace(/\s?([AP])M/, (_, x: string) => ` ${x.toLowerCase()}m`)
  expect(sdkLines(events)[0]).toContain(`at ${clock}`)
  await w.host.stop()
})

it('Main forgets a rejected event of a child that died before its result (#1958)', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  w.sdk.last().say(rejected(Math.floor(w.deps.wallMs() / 1000) + 4 * 3600))
  w.sdk.last().exit(1)
  await flush()
  await w.advance(2)
  await w.host.tick()
  await w.advance(4)
  await w.host.tick()
  expect(w.sdk.children).toHaveLength(2)
  w.sdk.last().say(rate429)
  await flush()
  const lines = sdkLines(events).filter((l) => l.includes('stopped') || l.includes('limit') || l.includes('minute'))
  expect(lines.at(-1)).toContain('in a minute')
  expect(lines.some((l) => l.includes('5-hour'))).toBe(false)
  await w.host.stop()
})

it('Main reads authentication_failed: the first report tells the owner the sign-in line, a later one in the window does not', async () => {
  const w = world()
  const events: unknown[] = []
  let first = true
  w.deps.tell = (e) => events.push(e)
  w.deps.authExpired = () => {
    const was = first
    first = false
    return was ? 'card' : null
  }
  await w.host.start()
  const expired = { type: 'assistant', error: 'authentication_failed', message: { content: [] } }
  w.sdk.last().say(expired)
  w.sdk.last().say(expired)
  await flush()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ kind: 'sdk_line', text: expect.stringContaining('Claude could not authenticate') })
  await w.host.stop()
})

it('Main: a turn that told the sign-in line ends with no stop line, and the next failed turn gets its own', async () => {
  const w = world()
  const events: Array<{ text?: string }> = []
  w.deps.tell = (e) => events.push(e as { text?: string })
  w.deps.authExpired = () => 'card'
  await w.host.start()
  const failed = {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    terminal_reason: 'completed',
    result: 'Invalid API key',
    errors: [],
  }
  w.sdk.last().say({ type: 'assistant', error: 'authentication_failed', message: { content: [] } })
  w.sdk.last().say(failed)
  await flush()
  expect(events.filter((e) => e.text?.includes('stopped'))).toEqual([])
  expect(events.filter((e) => e.text?.startsWith('Claude could not authenticate'))).toHaveLength(1)
  w.sdk.last().say(failed)
  await flush()
  expect(events.filter((e) => e.text?.includes('stopped'))).toHaveLength(1)
  await w.host.stop()
})

it('starts the unseen clock for unread owner rows from an older bridge', async () => {
  const w = world()
  const history = openHistory(join(w.home, 'history.sqlite'))
  const { MainQueueAge, wakeUnreadMain } = await import('../../src/main-inbound.ts')
  const age = new MainQueueAge(w.home)
  try {
    history.db.run(
      'CREATE TABLE main_inbound (id INTEGER PRIMARY KEY AUTOINCREMENT, message_key TEXT UNIQUE, notification TEXT NOT NULL)',
    )
    for (const trust of ['external', 'owner'])
      history.db
        .query('INSERT INTO main_inbound(notification) VALUES (?)')
        .run(JSON.stringify({ content: 'old', meta: { trust } }))
    wakeUnreadMain(history.db, w.home, w.deps.wallMs())
    expect(age.oldest()).toBe(w.deps.wallMs())
    const batch = claimMainInbound(history.db)
    expect(batch.messages).toHaveLength(2)
    expect(age.oldest()).toBe(w.deps.wallMs())
    claimMainInbound(history.db, batch.batch_id)
    expect(age.oldest()).toBeUndefined()
  } finally {
    age.close()
    history.close()
  }
})

it('uses the longer thinking threshold and lets a tool finish', async () => {
  const w = world()
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  w.sdk.last().say({ type: 'stream_event', event: { content_block: { type: 'thinking' } } })
  await flush()
  await w.advance(MAIN_RESTART.model_stall_thinking_s - 1)
  expect(w.host.status().needsYou).toBeUndefined()
  await w.advance(1)
  expect(w.host.status().needsYou?.kind).toBe('stuck')
  w.sdk.last().say({ type: 'stream_event', event: { content_block: { type: 'tool_use' } } })
  await flush()
  await w.advance(MAIN_RESTART.model_stall_thinking_s)
  expect(w.host.status().needsYou).toBeUndefined()
  await w.host.stop()
})

it('shares a failed turn’s stop line with the transcript watcher', async () => {
  const w = world()
  const h = openHistory(join(w.home, 'history.sqlite'))
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  try {
    await w.host.start()
    const uuid = '00000000-1234-4321-9876-000000000000'
    h.kvSet(`stop_reason:${w.id}:${uuid}`, '100')
    w.sdk.last().say({ type: 'assistant', parent_tool_use_id: null, uuid, message: { content: [] } })
    w.sdk.last().say({ type: 'result', subtype: 'success', api_error_status: 529 })
    await flush()
    expect(events).toEqual([])
  } finally {
    h.close()
    await w.host.stop()
  }
})

it('keeps a narrower live permission mode across relaunch, model and terminal changes', async () => {
  const w = world()
  w.cfg.args = ['--dangerously-skip-permissions']
  w.cfg.session.conversation_seen = true
  w.save()
  writeJsonAtomic(join(w.home, 'config.json'), loadExampleConfig('default'))
  await w.host.start()
  expect(w.sdk.last().options.permissionMode).toBe('bypassPermissions')
  writeJsonAtomic(join(w.home, 'sdk-host-requests/.main-permission'), {
    v: 1,
    action: 'set_permission_mode',
    ts: w.deps.wallMs(),
    mode: 'ask',
  })
  await w.host.tick()
  await flush()
  expect(w.sdk.last().permissionModes).toEqual(['default'])
  await w.host.stop()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  expect(w.sdk.last().options.permissionMode).toBe('default')
  w.cfg.args.push('--model=opus')
  w.save()
  await main.tick()
  expect(w.sdk.last().options).toMatchObject({ resume: w.id, model: 'opus', permissionMode: 'default' })
  const flip = new TerminalFlip({
    home: w.home,
    clock: { now: w.deps.wallMs },
    mainSdk: () => true,
    runtime: () => null,
    setRuntime: () => false,
    audit: () => {},
  })
  flip.open('main')
  await main.tick()
  const argv = w.pane.launches.at(-1)?.launch.argv
  expect(argv).toContain('--permission-mode=default')
  expect(argv).not.toContain('--dangerously-skip-permissions')
  await w.advance(10)
  await main.tick()
  flip.released('main')
  w.pane.rows = READY
  await main.tick()
  await w.advance(6)
  await main.tick()
  expect(w.sdk.last().options).toMatchObject({ resume: w.id, permissionMode: 'default' })
  await main.stop()
  w.cfg.session.id = '22222222-2222-3333-4444-555555555555'
  w.save()
  await main.start()
  expect(w.sdk.last().options.permissionMode).toBe('bypassPermissions')
  await main.stop()
})

for (const narrowing of [true, false]) {
  it(`handles a pending live ${narrowing ? 'narrowing' : 'widening'} before the replacement child starts`, async () => {
    const w = world()
    const lines: string[] = []
    w.deps.tell = (e) => {
      if (e.kind === 'sdk_line') lines.push(e.text)
    }
    w.cfg.args = ['--dangerously-skip-permissions']
    w.cfg.session.conversation_seen = true
    w.save()
    writeJsonAtomic(join(w.home, 'config.json'), loadExampleConfig('default'))
    const request = (mode: string) =>
      writeJsonAtomic(join(w.home, 'sdk-host-requests/.main-permission'), {
        v: 1,
        action: 'set_permission_mode',
        ts: w.deps.wallMs(),
        mode,
      })
    await w.host.start()
    const child = w.sdk.last()
    if (!narrowing) {
      request('ask')
      await w.host.tick()
      await flush()
      expect(child.permissionModes).toEqual(['default'])
      lines.length = 0
    }
    const pending = Promise.withResolvers<void>()
    child.setPermissionMode = (mode) => {
      child.permissionModes.push(mode)
      return pending.promise
    }
    try {
      request(narrowing ? 'ask' : 'bypass')
      await w.host.tick()
      expect(child.permissionModes.at(-1)).toBe(narrowing ? 'default' : 'bypassPermissions')
      w.cfg.args.push('--model=opus')
      w.save()
      await w.host.tick()
      expect(w.sdk.last().options).toMatchObject({ resume: w.id, model: 'opus', permissionMode: 'default' })
      expect(lines).toEqual([
        narrowing
          ? 'Main stopped before it confirmed Ask me. The saved setting for this conversation is Ask me.'
          : 'Main stopped before it confirmed Bypass all. The previous permission setting still applies.',
      ])
      request('auto')
      await w.host.tick()
      await flush()
      pending.resolve()
      await flush()
      await w.host.stop({ quiet: true })
      await w.host.start()
      expect(w.sdk.last().options.permissionMode).toBe('auto')
      expect(lines).toHaveLength(2)
    } finally {
      pending.resolve()
      await w.host.stop()
    }
  })
}

it('reports a wider live permission returning to its configured mode just once', async () => {
  const w = world()
  const notices: unknown[] = []
  w.deps.tell = (e) => notices.push(e)
  writeJsonAtomic(join(w.home, 'config.json'), loadExampleConfig('default'))
  await w.host.start()
  writeJsonAtomic(join(w.home, 'sdk-host-requests/.main-permission'), {
    v: 1,
    action: 'set_permission_mode',
    ts: w.deps.wallMs(),
    mode: 'auto',
  })
  await w.host.tick()
  await flush()
  await w.host.stop({ quiet: true })
  await w.host.start()
  await w.host.stop({ quiet: true })
  await w.host.start()
  expect(notices.filter((e) => JSON.stringify(e).includes('went back to Ask me'))).toHaveLength(1)
  await w.host.stop()
})

it('holds the terminal lease through slow pane startup without bridge retries', async () => {
  const w = world()
  w.cfg.args = []
  w.cfg.session.conversation_seen = true
  w.save()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  let sdkBridge = true
  const flip = new TerminalFlip({
    home: w.home,
    clock: { now: w.deps.wallMs },
    mainSdk: () => sdkBridge,
    runtime: () => null,
    setRuntime: () => false,
    audit: () => {},
  })
  flip.open('main')
  await main.tick()
  expect(w.pane.launches).toHaveLength(1)
  // An already signed SDK-side retry is the last open before both bridges go away.
  flip.open('main')
  await w.advance(60)
  w.pane.rows = READY
  await main.tick()
  sdkBridge = false
  expect(flip.open('main')).toBe('flipped')
  await main.tick()
  expect(w.sdk.children).toHaveLength(1)
  flip.released('main')
  await main.tick()
  await w.advance(6)
  await main.tick()
  expect(w.sdk.children).toHaveLength(2)
  await main.stop()
})

it('waits out a short stop-claim lock and records the failed turn once', async () => {
  const w = world()
  const { claimSdkStop } = await import('../../src/router/main-stop-claim.ts')
  const locker = Bun.spawn(
    [
      process.execPath,
      '-e',
      `
    const {Database}=require('bun:sqlite')
    const db=new Database(process.argv[1])
    db.run('BEGIN IMMEDIATE')
    console.log('locked')
    for await (const _ of Bun.stdin.stream()) {
      await Bun.sleep(Number(process.argv[2]))
      break
    }
    db.run('COMMIT')
    db.close()
  `,
      join(w.home, 'history.sqlite'),
      String(t(250)),
    ],
    { stdin: 'pipe', stdout: 'pipe' },
  )
  try {
    const first = await locker.stdout.getReader().read()
    expect(new TextDecoder().decode(first.value).trim()).toBe('locked')
    locker.stdin.write('release')
    locker.stdin.end()
    expect(claimSdkStop(w.home, w.id, 'assistant-turn', 123)).toBe(true)
    expect(claimSdkStop(w.home, w.id, 'assistant-turn', 124)).toBe(false)
  } finally {
    locker.stdin.end()
    await locker.exited
  }
})

it(
  'tells the owner about a failed turn when the stop-claim lock persists',
  async () => {
    const w = world()
    const h = openHistory(join(w.home, 'history.sqlite'))
    const notices: unknown[] = []
    w.deps.tell = (e) => notices.push(e)
    try {
      await w.host.start()
      h.db.run('BEGIN IMMEDIATE')
      w.sdk.last().say({ type: 'result', uuid: 'result-id', subtype: 'error', terminal_reason: 'budget_exhausted' })
      await flush()
      expect(notices).toContainEqual({
        kind: 'sdk_line',
        text: 'The main agent stopped because the turn reached its token budget.',
      })
      expect(w.audit).toContain('main_sdk_stop_line_failed')
    } finally {
      if (h.db.inTransaction) h.db.run('ROLLBACK')
      h.close()
      await w.host.stop()
    }
  },
  t(15_000),
)

it('advertises only the bypass capability of the launched query to its SDK bridge', async () => {
  const w = world()
  for (const [args, flag] of [
    [[], '0'],
    [['--allow-dangerously-skip-permissions'], '1'],
  ] as const) {
    w.cfg.args = [...args]
    w.save()
    await w.host.start()
    const options = w.sdk.last().options
    const env = { TALOS_APP_MAIN_BYPASS_ALLOWED: flag }
    expect(options).toMatchObject({ env, mcpServers: { 'talos-app': { env } } })
    await w.host.stop({ quiet: true })
  }
})

it('finishes a pending model restart after the old group can be reaped', async () => {
  const w = world()
  const reasons: unknown[] = []
  w.deps.publish = (s) => {
    if (s.stopReason) reasons.push(s.stopReason)
  }
  w.cfg.session.conversation_seen = true
  w.save()
  let gone = false
  const host = new MainSdkHost(
    w.deps,
    w.home,
    (input) => {
      if (!w.sdk.children.length)
        input.options.spawnClaudeCodeProcess?.({
          command: 'sleep',
          args: ['1'],
          env: {},
          signal: new AbortController().signal,
        })
      return w.sdk.queryFn(input)
    },
    async () => (gone ? 'gone' : 'alive'),
  )
  await host.start()
  w.cfg.args.push('--model=opus')
  w.save()
  await host.tick()
  expect(host.status().phase).toBe('blocked')
  await host.tick()
  expect(w.sdk.children).toHaveLength(1)
  gone = true
  await host.tick()
  expect(host.status().phase).toBe('running')
  expect(w.sdk.last().options).toMatchObject({ resume: w.id, model: 'opus' })
  await host.tick()
  expect(w.sdk.children).toHaveLength(2)
  expect(reasons).not.toContain('user')
  await host.stop()
})

it('SDK Main on a Max login publishes the plan label and no problem', async () => {
  const w = world({ apiProvider: 'firstParty', subscriptionType: 'Claude Max', tokenSource: 'claude.ai' })
  const published: unknown[] = []
  w.deps.publish = (_s, x) => published.push(x)
  await w.host.start()
  expect(published.at(-1)).toMatchObject({ account: { plan_label: 'Claude Max Subscription', problem_code: null } })
  await w.host.stop()
})

it('SDK Main refused for an API key, another provider or a free plan raises no sign-in card, and still shows the sentence', async () => {
  const base = { apiProvider: 'firstParty', subscriptionType: 'Claude Max', tokenSource: 'claude.ai' }
  for (const account of [
    { ...base, apiKeySource: 'ANTHROPIC_API_KEY' },
    { ...base, apiProvider: 'bedrock' },
    { ...base, subscriptionType: 'Claude Free' },
  ]) {
    const w = world(account)
    const events: { kind: string; text?: string }[] = []
    const published: unknown[] = []
    w.deps.tell = (e) => events.push(e as { kind: string; text?: string })
    w.deps.publish = (_s, x) => published.push(x)
    await w.host.start()
    expect(w.host.signedOut()).toBe(false)
    expect(w.host.status().needsYou).toBeUndefined() // no sign-in card and no start_stalled ("hasn't finished starting")
    expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
    expect(events.some((e) => e.kind === 'needs_you')).toBe(false)
    // nothing starts it again by itself: the same refusal is not retried until the owner starts Main
    await w.advance(24 * 3600)
    expect(w.sdk.children).toHaveLength(1)
    expect(w.host.status().phase).toBe('stopped')
    expect(published.some((x) => (x as { signin?: boolean }).signin === true)).toBe(false)
    expect(events.find((e) => e.kind === 'sdk_line')?.text).toStartWith(
      'Talos runs on a Claude Pro or Max subscription.',
    )
    expect(published.at(-1)).toMatchObject({ account: { problem_code: expect.any(String) } })
    await w.host.stop()
  }
})

it('SDK Main on a login that is not the claude.ai one, or with no account report, still raises the sign-in card', async () => {
  const base = { apiProvider: 'firstParty', subscriptionType: 'Claude Max', apiKeySource: 'none' }
  for (const account of [{ ...base, tokenSource: 'ANTHROPIC_AUTH_TOKEN' }, false] as const) {
    const w = world(account)
    await w.host.start()
    expect(w.host.signedOut()).toBe(true)
    await w.host.stop()
  }
})

it('expires a cut turn during restart backoff', async () => {
  const w = world()
  await w.host.start()
  try {
    raiseMainWake(w.home)
    await w.host.tick()
    w.sdk.last().exit(1)
    await flush()
    expect(w.host.status().phase).toBe('waiting_to_restart')
    await w.advance(360)
    await flush()
    expect(w.sdk.children).toHaveLength(2)
    expect(w.sdk.last().inputs).toHaveLength(0)
  } finally {
    await w.host.stop({ quiet: true })
  }
})

it('ignores a replay of the preceding result during the next Main turn', async () => {
  const w = world()
  await w.host.start()
  try {
    raiseMainWake(w.home)
    await w.host.tick()
    const child = w.sdk.last()
    const result = { type: 'result', subtype: 'success', session_id: w.id, uuid: crypto.randomUUID() }
    child.say(result)
    await flush()
    raiseMainWake(w.home)
    await w.host.tick()
    expect(w.host.turnIdle()).toBe(false)
    child.say(result)
    await flush()
    expect(w.host.turnIdle()).toBe(false)
    expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(true)
  } finally {
    await w.host.stop({ quiet: true })
  }
})

it('keeps a separate supervisor launch independent of the Mac picker', () => {
  const w = world()
  const desktop = join(w.home, 'desktop.json')
  const path = join(w.home, 'supervisor.json')
  writeJsonAtomic(desktop, { agent_dir: w.home, args: ['--dangerously-skip-permissions'] })
  for (const cfg of [
    { agent_dir: w.home, args: ['--permission-mode', 'default'] },
    { agent_dir: join(w.home, 'other') },
  ]) {
    writeJsonAtomic(path, { ...cfg, main: { runtime: 'sdk' } })
    expect(readSupervisorConfig(w.home, w.home, desktop)).toHaveProperty(
      'args',
      cfg.args ?? ['--dangerously-load-development-channels', 'server:talos-app'],
    )
  }
})

it('waits for a child-initiated turn before changing models', async () => {
  const w = world()
  await w.host.start()
  try {
    const child = w.sdk.last()
    child.assistant('Continuing after the background task')
    await flush()
    w.cfg.args = ['--model=opus']
    w.save()
    await w.host.tick()
    expect(child.closed).toBe(false)
    child.say({ type: 'result', subtype: 'success', session_id: w.id })
    await flush()
    await w.host.tick()
    expect(child.closed).toBe(true)
    expect(w.sdk.children).toHaveLength(2)
  } finally {
    await w.host.stop({ quiet: true })
  }
})

it('rechecks a takeover blocker once a minute and starts when the channel is free', async () => {
  const w = world()
  const blocker = { resource: 'bridge' as const, holderPid: 201, sessionPid: 200, folder: null }
  const events: unknown[] = []
  let checks = 0
  w.deps.takeover = async () => (++checks < 3 ? [blocker] : [])
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  expect(w.host.status()).toMatchObject({ phase: 'blocked', blockers: [{ resource: 'bridge', sessionPid: 200 }] })
  expect(w.host.status().note).toContain('holds the Talos bridge')
  await w.advance(59)
  expect(checks).toBe(1)
  await w.advance(1)
  expect(checks).toBe(2)
  expect(events.filter((e) => (e as { kind: string }).kind === 'blocked')).toHaveLength(1)
  await w.advance(60)
  expect(w.host.status().phase).toBe('running')
  expect(w.host.status().blockers).toBeUndefined()
  await w.host.stop()
})

it('reaps the previous supervisor’s recorded child before checking the channels', async () => {
  const w = world()
  let start: string | null = null
  const original = new MainSdkHost(
    w.deps,
    w.home,
    (input) => {
      input.options.spawnClaudeCodeProcess?.({
        command: 'true',
        args: [],
        env: {},
        signal: new AbortController().signal,
      })
      start = systemIdentity.processStartTime(original.status().panePid!)
      return w.sdk.queryFn(input)
    },
    async () => 'gone',
  )
  await original.start()
  const pid = original.status().panePid!
  const order: unknown[] = []
  let gone = false
  const replacement = new MainSdkHost(w.deps, w.home, w.sdk.queryFn, async (pid, token) => {
    order.push([pid, token])
    return gone ? 'gone' : 'alive'
  })
  w.deps.takeover = async () => {
    order.push('takeover')
    return []
  }
  try {
    await replacement.start()
    expect(order).toEqual([[pid, start]])
    expect(replacement.status().phase).toBe('blocked')
    gone = true
    await w.advance(60)
    await replacement.tick()
    expect(order).toEqual([[pid, start], [pid, start], 'takeover'])
    expect(replacement.status().phase).toBe('running')
  } finally {
    await replacement.stop({ quiet: true })
    await original.stop({ quiet: true })
  }
})

it('keeps one owner-facing reason for each refused Main launch', async () => {
  for (const [args, why] of [
    [['--effort=unknown'], 'unknown effort'],
    [['--settings', '{"env":{"ANTHROPIC_API_KEY":"private-value"}}'], 'ANTHROPIC_API_KEY'],
    [['--bare'], '--bare'],
  ] as const) {
    const w = world()
    w.cfg.args = [...args]
    w.save()
    const events: unknown[] = []
    w.deps.tell = (e) => events.push(e)
    await w.host.start()
    expect(w.host.status()).toMatchObject({
      phase: 'stopped',
      stopReason: 'start_failed',
      note: expect.stringContaining(why),
    })
    expect(w.host.status().needsYou).toBeUndefined()
    expect(events).toEqual([{ kind: 'sdk_line', text: w.host.status().note, stopped: true }])
    expect(JSON.stringify(events)).not.toContain('private-value')
    expect(w.sdk.children).toHaveLength(0)
  }
})

it('a claude_path that no longer exists stops Main with one stopped line (what the outbox retries)', async () => {
  const w = world()
  w.cfg.claude_path = join(w.home, 'removed', 'claude')
  w.save()
  // the real lookup: the path in supervisor.json leads nowhere
  w.deps.resolveClaude = (path) => (existsSync(path) ? path : null)
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  expect(events).toEqual([{ kind: 'sdk_line', text: w.host.status().note, stopped: true }])
  expect(w.host.status().note).toContain('configured Claude')
  expect(w.sdk.children).toHaveLength(0)
})

it.each(['halt', 'replacement'] as const)('rejects the previous SDK spawn callback after %s', async (end) => {
  const w = world()
  let spawnChild!: () => unknown
  const host = new MainSdkHost(
    w.deps,
    w.home,
    (input) => {
      const spawn = input.options.spawnClaudeCodeProcess!
      spawnChild = () => spawn({ command: '/bin/true', args: [], env: {}, signal: new AbortController().signal })
      return w.sdk.queryFn(input)
    },
    async () => 'gone',
  )
  await host.start()
  const previous = spawnChild
  try {
    if (end === 'halt') host.halt()
    else {
      await host.stop({ quiet: true })
      await host.start()
    }
    expect(previous).toThrow('Main’s SDK launch is no longer active.')
    expect(host.status().panePid).toBeNull()
  } finally {
    await host.idle()
    await host.stop({ quiet: true })
  }
})

it('only a root SDK frame starts a Main turn', async () => {
  const w = world()
  await w.host.start()
  const child = w.sdk.last()
  for (const type of ['assistant', 'stream_event']) {
    child.say({ type, parent_tool_use_id: 'background-tool' })
    await flush()
    expect(w.host.turnIdle()).toBe(true)
    expect(existsSync(join(w.home, MAIN_TURN_FILE))).toBe(false)
  }
  child.say({ type: 'stream_event', parent_tool_use_id: null })
  await flush()
  expect(w.host.turnIdle()).toBe(false)
  await w.host.stop()
})

it('pools SDK Main plan readings and counts each completed turn once', async () => {
  const w = world()
  await w.host.start()
  const child = w.sdk.last()
  child.say({
    type: 'rate_limit_event',
    session_id: w.id,
    rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.42 },
  })
  const result = {
    type: 'result',
    subtype: 'success',
    uuid: crypto.randomUUID(),
    session_id: w.id,
    usage: { input_tokens: 9, output_tokens: 3 },
    total_cost_usd: 0.01,
  }
  child.say(result)
  child.say(result)
  await flush()
  const pool = new UsagePool()
  pool.readThreads(w.home, null, w.deps.wallMs(), w.id)
  expect(pool.readings(undefined, w.deps.wallMs())).toContainEqual(
    expect.objectContaining({ kind: 'seven_day', percent: 42 }),
  )
  expect(new TokenLedger({ home: w.home }).totals({ thread: 'main' }).byRuntime.sdk).toMatchObject({
    turns: 1,
    input: 9,
    output: 3,
  })
  await w.host.stop()
})

it('writes Main’s context from its own reply and the result’s window, and sdkMainState carries it (#1465)', async () => {
  const w = world()
  await w.host.start()
  const child = w.sdk.last()
  child.say({
    type: 'assistant',
    session_id: w.id,
    parent_tool_use_id: null,
    message: { usage: { input_tokens: 6, cache_creation_input_tokens: 1200, cache_read_input_tokens: 40000 } },
  } as never)
  child.say({
    type: 'result',
    subtype: 'success',
    uuid: crypto.randomUUID(),
    session_id: w.id,
    usage: { input_tokens: 9, output_tokens: 3 },
    modelUsage: { m: { contextWindow: 1_000_000 } },
  } as never)
  await flush()
  expect(JSON.parse(readFileSync(join(w.home, MAIN_CONTEXT_FILE), 'utf8'))).toMatchObject({
    session_id: w.id,
    tokens: 41206,
    window: 1_000_000,
  })
  await w.host.stop()
})

// #1533: the header's window is the one the session's own context call reports (what /context shows), not the result's model window
async function replyThenResult(w: ReturnType<typeof world>, window: number) {
  const child = w.sdk.last()
  child.say({
    type: 'assistant',
    session_id: w.id,
    parent_tool_use_id: null,
    message: { usage: { input_tokens: 6, cache_creation_input_tokens: 1000, cache_read_input_tokens: 87994 } },
  } as never)
  child.say({
    type: 'result',
    subtype: 'success',
    uuid: crypto.randomUUID(),
    session_id: w.id,
    usage: { input_tokens: 9, output_tokens: 3 },
    modelUsage: { m: { contextWindow: window } },
  } as never)
  await flush()
  await flush()
  return JSON.parse(readFileSync(join(w.home, MAIN_CONTEXT_FILE), 'utf8'))
}

it('Main’s context window is the session’s own (400k), not the result’s 1M (#1533)', async () => {
  const w = world(true, {
    contextUsage: { totalTokens: 89_000, maxTokens: 400_000, rawMaxTokens: 1_000_000, percentage: 22.25 },
  })
  await w.host.start()
  expect(await replyThenResult(w, 1_000_000)).toMatchObject({ tokens: 89_000, window: 400_000 })
  await w.host.stop()
})

it('Main on a true 1M window still reads against 1M (#1533)', async () => {
  const w = world(true, {
    contextUsage: { totalTokens: 89_000, maxTokens: 1_000_000, rawMaxTokens: 1_000_000, percentage: 8.9 },
  })
  await w.host.start()
  expect(await replyThenResult(w, 1_000_000)).toMatchObject({ tokens: 89_000, window: 1_000_000 })
  await w.host.stop()
})

it('Main whose child cannot say its window keeps the result’s (#1533)', async () => {
  const w = world()
  await w.host.start()
  expect(await replyThenResult(w, 1_000_000)).toMatchObject({ tokens: 89_000, window: 1_000_000 })
  await w.host.stop()
})

it('answers a typed /context for Main in the thread, and types nothing into Main (#1531)', async () => {
  const w = world(true, {
    contextUsage: { totalTokens: 89_000, maxTokens: 400_000, rawMaxTokens: 1_000_000, percentage: 22.25 },
    commands: [{ name: 'context' }],
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(await mainCommand(w, '/context')).toEqual({ ok: true, text: 'Context: 89k of 400k tokens (22%).' })
  expect(child.inputs).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

/** A clock that fires timers only when the test moves it, so a two-minute wait costs no real time. */
function manualClock(): Clock & { advance(ms: number): void } {
  let t = 0
  let next = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      timers.set(++next, { at: t + ms, fn })
      return next
    },
    clearTimeout: (h) => void timers.delete(h as number),
    advance(ms) {
      t += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at <= t) {
          timers.delete(id)
          timer.fn()
        }
      }
    },
  }
}

it('Main waits past the threads 60 s bound for a slow initialization (a long resumed conversation) and starts', async () => {
  const w = world()
  const clock = manualClock()
  let release!: () => void
  const slow = new Promise<void>((r) => {
    release = r
  })
  const host = new MainSdkHost(w.deps, w.home, (options) => {
    const child = w.sdk.queryFn(options)
    const real = child.initializationResult.bind(child)
    child.initializationResult = async () => {
      await slow
      return real()
    }
    return child
  })
  host.initWait = { clock, ms: MAIN_INIT_MS }
  const started = host.start()
  await flush()
  clock.advance(2 * 60_000)
  await flush()
  release()
  await started
  expect(w.audit).not.toContain('main_sdk_init_failed')
  expect(host.status().phase).toBe('running')
  await host.stop()
})

it('Main still fails a start whose initialization never answers, at the Main bound', async () => {
  const never = world()
  const clock = manualClock()
  const sdk = fakeSdkQuery({ initNever: true })
  const host = new MainSdkHost(never.deps, never.home, sdk.queryFn)
  host.initWait = { clock, ms: MAIN_INIT_MS }
  const started = host.start()
  await flush()
  clock.advance(MAIN_INIT_MS - 1)
  await flush()
  expect(never.audit).not.toContain('main_sdk_init_failed')
  clock.advance(1)
  await started
  expect(never.audit).toContain('main_sdk_init_failed')
  expect(host.status().phase).toBe('waiting_to_restart')
  await host.stop()
})

it('the health beat retains sign-in while SDK Main is signed out', async () => {
  const { utimesSync } = await import('node:fs')
  const { HealthMonitor, MAIN_STATE_FRESH_MS } = await import('../../src/health/monitor.ts')
  const w = world(false)
  w.deps.publish = firstStartWiring(w.home, () => {}, {
    statusPath: join(w.home, 'supervisor-status.json'),
    writePrivate: writeFileSync,
  }).publish
  const ctx = {
    env: { home: w.home },
    paths: { home: w.home },
    clock: { now: Date.now },
    store: { kvGet: () => null },
    mod: { live: false },
    search: { available: true },
  }
  const monitor = new HealthMonitor(ctx as unknown as BridgeContext, { connected: () => true, freeBytes: () => 1 })
  try {
    await w.host.start()
    expect(monitor.build().main).toBe('signin')
    const past = new Date(Date.now() - MAIN_STATE_FRESH_MS - 1000)
    utimesSync(join(w.home, 'run/main-state'), past, past)
    for (let i = 0; i < 20; i++) await w.advance(1)
    expect(w.host.signedOut()).toBe(true)
    expect(monitor.build().main).toBe('signin')
  } finally {
    await w.host.stop()
  }
})

it('SDK Main wakes for a message queued while stopped', async () => {
  const w = world()
  const history = openHistory(join(w.home, 'history.sqlite'))
  try {
    await w.host.start()
    await w.host.stop()
    queueMainInbound(
      history.db,
      w.home,
      {
        content: 'Please check the build',
        meta: { trust: 'owner', message_id: 'm_build', kind: 'text', thread_id: 'general' },
      },
      w.deps.wallMs(),
    )
    await w.host.start()
    await w.host.tick()
    await flush()
    expect(w.host.status().phase).toBe('running')
    expect(claimMainInbound(history.db).messages).toHaveLength(1)
    expect(JSON.stringify(w.sdk.last().inputs)).toContain(MAIN_POINTER)
  } finally {
    history.close()
    await w.host.stop()
  }
})

const SIGNED_IN = {
  apiProvider: 'firstParty',
  subscriptionType: 'Claude Max',
  apiKeySource: 'none',
  tokenSource: 'claude.ai',
}
function sendOwnerMessage(w: ReturnType<typeof world>, id: string) {
  const history = openHistory(join(w.home, 'history.sqlite'))
  try {
    queueMainInbound(
      history.db,
      w.home,
      { content: 'Hello', meta: { trust: 'owner', message_id: id, kind: 'text', thread_id: 'general' } },
      w.deps.wallMs(),
    )
  } finally {
    history.close()
  }
}

it('SDK Main starts again on an explicit start after a refused sign-in', async () => {
  const w = world(false)
  try {
    await w.host.start()
    expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
    expect(w.host.signedOut()).toBe(true)
    w.sdkOpts.account = SIGNED_IN
    await w.host.start()
    await flush()
    expect(w.sdk.children).toHaveLength(2)
    expect(w.host.status().phase).toBe('running')
  } finally {
    await w.host.stop({ quiet: true })
  }
})

it('the control-file start word starts SDK Main again after a refused sign-in', async () => {
  const w = world(false)
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  try {
    await main.attachOrStart(true)
    expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
    w.sdkOpts.account = SIGNED_IN
    await applyControl(w.home, 'start', main)
    await flush()
    expect(w.sdk.children).toHaveLength(2)
    expect(main.status().phase).toBe('running')
  } finally {
    await main.stop({ quiet: true })
  }
})

it('SDK Main starts again for a new owner message after a refused sign-in', async () => {
  const w = world(false)
  try {
    await w.host.start()
    expect(w.host.status().phase).toBe('stopped')
    w.sdkOpts.account = SIGNED_IN
    sendOwnerMessage(w, 'm_after_refusal')
    await w.advance(1)
    await flush()
    expect(w.sdk.children).toHaveLength(2)
    expect(w.host.status().phase).toBe('running')
    await w.host.tick()
    expect(JSON.stringify(w.sdk.last().inputs)).toContain(MAIN_POINTER)
  } finally {
    await w.host.stop({ quiet: true })
  }
})

it('SDK Main never retries a refused sign-in on its own across long waits', async () => {
  const w = world(false)
  try {
    await w.host.start()
    expect(w.host.status().phase).toBe('stopped')
    w.sdkOpts.account = SIGNED_IN
    for (let i = 1; i <= 5; i++) {
      w.advanceTo(100 + i * 86_400)
      await w.host.tick()
      await flush()
    }
    expect(w.sdk.children).toHaveLength(1)
    expect(w.host.status().phase).toBe('stopped')
  } finally {
    await w.host.stop({ quiet: true })
  }
})

it('owner Stop interrupts SDK initialization', async () => {
  const w = world()
  const phases: string[] = []
  w.deps.publish = (status) => {
    phases.push(status.phase)
  }
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const main = new MainRuntime(w.home, w.deps, (opts) => {
    const child = w.sdk.queryFn(opts)
    const init = child.initializationResult.bind(child)
    child.initializationResult = async () => {
      entered.resolve()
      await release.promise
      return init()
    }
    return child
  })
  const start = main.attachOrStart(true)
  await entered.promise
  const stop = applyControl(w.home, 'stop', main)
  await flush()
  const whenStopWasPolled = main.status().phase
  release.resolve()
  await Promise.all([start, stop])
  expect(main.status().phase).toBe('stopped')
  expect({ whenStopWasPolled, ranAfterStop: phases.includes('running') }).toEqual({
    whenStopWasPolled: 'stopped',
    ranAfterStop: false,
  })
})

it('the owner stop word keeps SDK Main stopped: no restart after it, even from a crash backoff (#1467)', async () => {
  const w = world()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  w.sdk.last().exit(1)
  await flush()
  await main.tick()
  expect(main.status().phase).toBe('waiting_to_restart')
  await applyControl(w.home, 'stop', main)
  expect(main.status().phase).toBe('stopped')
  expect(stopMarkerKind(w.home)).toBe('owner')
  for (let i = 0; i < 4; i++) {
    await w.advance(30)
    await main.tick()
  }
  expect(main.status().phase).toBe('stopped')
  expect(w.sdk.children).toHaveLength(1)
  expect(w.audit).not.toContain('main_sdk_restart')
})

it('ignores a cut marker after the wall clock moves back a day', async () => {
  const w = world()
  writeJsonAtomic(join(w.home, MAIN_TURN_FILE), { session: w.id, times: [], at: w.deps.wallMs() + 86_400_000 })
  try {
    await w.host.start()
    await flush()
    expect(w.host.status().phase).toBe('running')
    expect(continued(w)).toBe(false)
  } finally {
    await w.host.stop()
  }
})

it('keeps the foreground query through an empty background task result', async () => {
  const w = world()
  await w.host.start()
  try {
    const child = w.sdk.last()
    child.assistant('Working on the foreground request')
    await flush()
    expect(w.host.turnIdle()).toBe(false)
    w.cfg.args = ['--model=opus']
    w.save()
    child.say({
      type: 'result',
      subtype: 'success',
      result: '',
      is_error: false,
      num_turns: 0,
      origin: { kind: 'task-notification' },
    })
    await flush()
    await w.host.tick()
    expect(child.closed).toBe(false)
  } finally {
    await w.host.stop()
  }
})

// #1469: a typed slash command for SDK Main is answered by its host, through the one request and answer file
async function startMainCommand(w: ReturnType<typeof world>, line: string) {
  // the run's live file (a real child's pid is not needed here): the epoch is the host's own
  mkdirSync(join(w.home, 'run'), { recursive: true })
  writeJsonAtomic(join(w.home, 'run/main-sdk-live'), {
    session: w.id,
    at: w.deps.wallMs(),
    epoch: w.host['epoch'],
    busy: false,
  })
  const ctx = {
    paths: { home: w.home },
    clock: { now: () => w.deps.wallMs(), setTimeout: (fn: () => void) => void setImmediate(fn), clearTimeout() {} },
  } as unknown as BridgeContext
  const asked = askMainCommand(ctx, line)
  await flush()
  await w.host.tick()
  return { asked }
}
async function mainCommand(w: ReturnType<typeof world>, line: string) {
  return (await startMainCommand(w, line)).asked
}

it('answers a typed /mcp for Main: the list in words, and enable and disable through the SDK toggle', async () => {
  const w = world(true, {
    mcp: [
      { name: 'echo-test', status: 'connected' },
      { name: 'files', status: 'failed' },
    ],
    commands: [{ name: 'compact' }],
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(await mainCommand(w, '/mcp')).toEqual({ ok: true, text: 'echo-test: connected\nfiles: failed' })
  expect(await mainCommand(w, '/mcp disable echo-test')).toEqual({ ok: true, text: 'echo-test is off now.' })
  expect(await mainCommand(w, '/mcp enable echo-test')).toEqual({ ok: true, text: 'echo-test is on now.' })
  expect(child.toggles).toEqual([
    ['echo-test', false],
    ['echo-test', true],
  ])
  expect((await mainCommand(w, '/mcp disable nope')).ok).toBe(false)
  expect(child.toggles).toHaveLength(2)
  expect(child.inputs).toHaveLength(0) // nothing was typed into Main
  await w.host.stop({ quiet: true })
})

it('writes the SDK tool-server list for the app at start and after a /mcp command', async () => {
  const w = world(true, {
    mcp: [
      { name: 'notes', status: 'connected', scope: 'user', tools: [{ name: 'a' }, { name: 'b' }] },
      { name: 'claude.ai Docs', status: 'needs-auth', scope: 'claudeai' },
    ],
    commands: [{ name: 'compact' }],
  })
  await w.host.attachOrStart(true)
  w.sdk.last().init()
  await flush()
  await flush()
  expect(readMainMcpServers(w.home, w.id)).toEqual([
    { name: 'notes', status: 'connected', scope: 'user', tools: 2 },
    { name: 'claude.ai Docs', status: 'needs-auth', scope: 'claudeai' },
  ])
  expect((await mainCommand(w, '/mcp disable notes')).ok).toBe(true)
  await flush()
  expect(readMainMcpServers(w.home, w.id)?.[0]).toMatchObject({ name: 'notes', status: 'disabled' })
  await w.host.stop({ quiet: true })
})

// A server the owner switched off is denied at the next launch, so the SDK stops reporting it. It must still be listed (as off) and be
// switchable back on, and Main's own list file must say so.
it('keeps a switched-off server listed as off after a restart, and /mcp enable turns it back on', async () => {
  const w = world(true, {
    mcp: [{ name: 'notes', status: 'connected', scope: 'user', tools: [{ name: 'a' }] }],
    commands: [{ name: 'compact' }],
  })
  setMcpOff(w.home, 'files', true)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  child.init()
  await flush()
  await flush()
  expect(readMainMcpServers(w.home, w.id)).toEqual([
    { name: 'notes', status: 'connected', scope: 'user', tools: 1 },
    { name: 'files', status: 'disabled' },
  ])
  expect((await mainCommand(w, '/mcp')).text).toBe('notes: connected\nfiles: disabled')
  expect((await mainCommand(w, '/mcp enable files')).ok).toBe(true)
  expect(readMcpOff(w.home)).toEqual([])
  expect(child.toggles).toEqual([]) // the SDK never started it, so there is nothing to toggle
  await flush()
  expect(readMainMcpServers(w.home, w.id)).toEqual([
    { name: 'notes', status: 'connected', scope: 'user', tools: 1 },
    { name: 'files', status: 'pending' },
  ])
  await w.host.stop({ quiet: true })
})

it('types an SDK command into idle Main as a turn, and tells a busy Main to wait', async () => {
  const w = world(true, { commands: [{ name: 'compact' }] })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  const a = await mainCommand(w, '/compact')
  expect(a.ok).toBe(true)
  expect(JSON.stringify(child.inputs)).toContain('/compact')
  // that turn is still open: a second command waits
  expect(await mainCommand(w, '/compact')).toMatchObject({
    ok: false,
    text: expect.stringContaining('turn is running'),
  })
  expect(child.inputs).toHaveLength(1)
  await w.host.stop({ quiet: true })
})

// The CLI answers most built-ins with a result that ran no turn; that text is the answer posted in the thread, not "Sent /x to the session."
it('answers a typed command with the CLI’s own words when its result ran no turn', async () => {
  const w = world(true, {
    commands: [{ name: 'usage' }, { name: 'compact' }],
    script: [[sdkResult({ numTurns: 0, result: 'Plan usage: 12% of the week used.' })]],
  })
  const told: unknown[] = []
  ;(w.deps as { tell?: (x: unknown) => void }).tell = (x) => void told.push(x)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(await mainCommand(w, '/usage')).toEqual({ ok: true, text: 'Plan usage: 12% of the week used.' })
  expect(JSON.stringify(child.inputs)).toContain('/usage')
  await flush()
  expect(w.host.turnIdle()).toBe(true) // the answered line leaves Main idle
  expect(JSON.stringify(told)).not.toContain('Plan usage') // the result is the answer, never also a second line in the thread
  await w.host.stop({ quiet: true })
})

it('a typed command whose answer does not come in time reads "Sent"', async () => {
  const w = world(true, { commands: [{ name: 'usage' }], script: [[]] })
  await w.host.attachOrStart(true)
  w.host['reply'].ms = 30
  expect(await mainCommand(w, '/usage')).toEqual({ ok: true, text: 'Sent /usage to the session.' })
  await w.host.stop({ quiet: true })
})

it('a typed command that runs a real turn reads "Sent": its result is not an answer', async () => {
  const w = world(true, {
    commands: [{ name: 'review' }],
    script: [[sdkResult({ numTurns: 2, result: 'Reviewed.' })]],
  })
  await w.host.attachOrStart(true)
  expect(await mainCommand(w, '/review')).toEqual({ ok: true, text: 'Sent /review to the session.' })
  await w.host.stop({ quiet: true })
})

it('Main’s /mcp keeps its own answer while the catch exists', async () => {
  const w = world(true, {
    mcp: [{ name: 'files', status: 'connected' }],
    commands: [{ name: 'usage' }],
    script: [[sdkResult({ numTurns: 0, result: 'typed instead' })]],
  })
  await w.host.attachOrStart(true)
  expect(await mainCommand(w, '/mcp')).toEqual({ ok: true, text: 'files: connected' })
  expect(w.sdk.last().inputs).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

// The SDK's own list is the gate; a built-in the terminal opens a menu for is typed and the CLI answers it in words. Only a sign-out is refused.
it('Main types bare /config, /agents and /output-style, and the CLI’s words are the answer (bare /model is Talos’s own, #1706)', async () => {
  for (const [line, words] of [
    ['/config', 'Config: theme dark'],
    ['/agents', 'Agents: general-purpose'],
    ['/output-style', 'Output style: default'],
  ] as const) {
    const w = world(true, {
      commands: [{ name: line.slice(1) }],
      script: [[sdkResult({ numTurns: 0, result: words })]],
    })
    await w.host.attachOrStart(true)
    expect(await mainCommand(w, line), line).toEqual({ ok: true, text: words })
    expect(JSON.stringify(w.sdk.last().inputs)).toContain(line)
    await w.host.stop({ quiet: true })
  }
})

it('Main types /hooks even when the session does not list it, and shows the CLI’s own line', async () => {
  const w = world(true, {
    commands: [{ name: 'compact' }],
    script: [[sdkResult({ numTurns: 0, result: '/hooks isn’t available in this environment.' })]],
  })
  await w.host.attachOrStart(true)
  expect(await mainCommand(w, '/hooks')).toEqual({ ok: true, text: '/hooks isn’t available in this environment.' })
  expect(JSON.stringify(w.sdk.last().inputs)).toContain('/hooks')
  await w.host.stop({ quiet: true })
})

it('Main still refuses /logout, listed or not, and types nothing', async () => {
  const w = world(true, { commands: [{ name: 'logout' }] })
  await w.host.attachOrStart(true)
  expect(await mainCommand(w, '/logout')).toMatchObject({
    ok: false,
    text: expect.stringContaining('/logout needs the terminal'),
  })
  expect(w.sdk.last().inputs).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

// R1-1: a sign-out or sign-in, in any spelling and with any arguments, is never typed into Main
it('Main refuses /logout and /login in every spelling and types nothing', async () => {
  const w = world(true, { commands: [{ name: 'logout' }, { name: 'login' }] })
  await w.host.attachOrStart(true)
  for (const line of ['/logout now', '/Logout', '/LOGOUT', '/logout\tx', '/login', '/Login now']) {
    const a = await mainCommand(w, line)
    expect(a.ok, line).toBe(false)
    expect(a.text, line).toContain('needs the terminal')
  }
  expect(w.sdk.last().inputs).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

// R1-2: the first command's late result must not be taken as the second command's answer
it('a late result of an earlier command is never the next command’s answer on Main', async () => {
  const w = world(true, {
    commands: [{ name: 'usage' }],
    script: [[], [{ hold: 'go' }, sdkResult({ numTurns: 0, result: 'SECOND' })]],
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  w.host['reply'].ms = 30
  expect(await mainCommand(w, '/usage')).toEqual({ ok: true, text: 'Sent /usage to the session.' }) // gave up
  w.host['busy'] = false // Main reads idle again before the first result came
  w.host['reply'].ms = 5_000
  const second = await startMainCommand(w, '/usage')
  for (let i = 0; i < 50 && child.inputs.length < 2; i++) await new Promise((r) => setTimeout(r, 5)) // the second line is typed
  child.say(sdkResult({ numTurns: 0, result: 'FIRST' })) // the first line's late result comes while the second waits
  await flush()
  child.release('go')
  expect(await second.asked).toEqual({ ok: true, text: 'SECOND' })
  await w.host.stop({ quiet: true })
})

it('Main offers a repeated result to the catch once: the uuid dedupe comes first', async () => {
  const w = world(true, {
    commands: [{ name: 'usage' }],
    script: [
      [
        { ...sdkResult({ numTurns: 0, result: 'ONE' }), uuid: 'u-1' },
        { ...sdkResult({ numTurns: 0, result: 'ONE' }), uuid: 'u-1' },
      ],
    ],
  })
  await w.host.attachOrStart(true)
  const offered: string[] = []
  const reply = w.host['reply']
  const offer = reply.offer.bind(reply)
  reply.offer = (m) => {
    if (m.type === 'result') offered.push(String((m as { result?: unknown }).result))
    return offer(m)
  }
  expect(await mainCommand(w, '/usage')).toEqual({ ok: true, text: 'ONE' })
  await flush()
  expect(offered).toEqual(['ONE']) // the repeat never reached the catch
  await w.host.stop({ quiet: true })
})

it('starts with an appended prompt file relative to the agent folder', async () => {
  for (const relative of [false, true]) {
    const w = world()
    const file = join(w.home, 'brief.md')
    writeFileSync(file, 'Use short sentences.')
    w.cfg.args.push('--append-system-prompt-file=' + (relative ? 'brief.md' : file))
    w.save()
    try {
      await w.host.start()
      expect(w.host.status().phase, relative ? 'relative path' : 'absolute path').toBe('running')
      expect(w.sdk.last().options.systemPrompt).toMatchObject({ append: 'Use short sentences.' })
    } finally {
      await w.host.stop()
    }
  }
})

it('passes both configured plugin directories to the SDK child', async () => {
  const w = world()
  const dirs = ['calendar', 'notes'].map((name) => join(w.home, name))
  for (const dir of dirs) {
    mkdirSync(dir)
    w.cfg.args.push('--plugin-dir', dir)
  }
  w.save()
  try {
    await w.host.start()
    expect(w.host.status().phase).toBe('running')
    const { args } = await sdkSpawn(w.sdk.last().options)
    // the SDK writes each plugins entry as one `--plugin-dir=<path>` argument
    expect(args.filter((arg) => arg.startsWith('--plugin-dir='))).toEqual(dirs.map((dir) => `--plugin-dir=${dir}`))
  } finally {
    await w.host.stop()
  }
})

// A failed start says why: the error's message and the end of the child's stderr go into the audit line, cleaned.
function childWritingToStderr(w: ReturnType<typeof world>, script: string, initFails: string) {
  const fake = fakeSdkQuery({ initFails })
  return (p: Parameters<typeof fake.queryFn>[0]) => {
    const spawn = (p.options as Options).spawnClaudeCodeProcess as NonNullable<Options['spawnClaudeCodeProcess']>
    spawn({
      command: 'sh',
      args: ['-c', script],
      cwd: w.home,
      env: { PATH: process.env.PATH ?? '' },
      signal: new AbortController().signal,
    })
    const child = fake.queryFn(p)
    const reject = child.initializationResult.bind(child)
    // the real child has run for seconds when initialization fails: let this one write first
    child.initializationResult = async () => {
      await new Promise((r) => setTimeout(r, t(400)))
      return reject()
    }
    return child
  }
}
const stderrScript = (lines: string) => `printf '%s\\n' ${lines} >&2; sleep 60`

it('a failed initialization audits the error and a stderr file name, never the stderr; the file is cleaned', async () => {
  const home = process.env.HOME
  process.env.HOME = '/home/alex'
  try {
    const w = world()
    const script = stderrScript(
      "'starting' 'opened /home/alex/.claude/projects/x.jsonl' 'CLAUDE_CODE_OAUTH_TOKEN=sk" +
        "-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' 'MCP server talos-app connected'",
    )
    const host = new MainSdkHost(w.deps, w.home, childWritingToStderr(w, script, 'resume failed in /home/alex/notes'))
    host.initWait = { clock: manualClock(), ms: MAIN_INIT_MS }
    await host.start()
    const row = w.auditFields.find((f) => f.event === 'main_sdk_init_failed')
    expect(row).toBeDefined()
    expect(row?.error).toBe('resume failed in ~/notes')
    expect(row?.stderr).toBeUndefined()
    expect(JSON.stringify(row)).not.toContain('MCP server')
    const file = join(w.home, 'problems', 'sdk-start', row?.stderr_file as string)
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('MCP server talos-app connected')
    expect(text).toContain('opened ~/.claude/projects/x.jsonl')
    expect(text).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ')
    expect(text).not.toContain('/home/alex')
    await host.stop()
  } finally {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
  }
})

it('a child that exits by itself is audited with its own exit code, not the signal of the close that follows', async () => {
  const w = world()
  const script = "echo 'the real reason' >&2; exit 3"
  const host = new MainSdkHost(w.deps, w.home, childWritingToStderr(w, script, 'the process exited'))
  host.initWait = { clock: manualClock(), ms: MAIN_INIT_MS }
  await host.start()
  const row = w.auditFields.find((f) => f.event === 'main_sdk_init_failed')
  expect(row?.exit_code).toBe('3')
  expect(row?.exit_signal).toBeUndefined()
  await host.stop()
})

it('the child’s stderr reaches the start-error classifier: a root refusal in it ends the start for good, with no restart', async () => {
  const w = world()
  const script = stderrScript(
    "'--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons'",
  )
  const host = new MainSdkHost(w.deps, w.home, childWritingToStderr(w, script, 'the process exited with code 1'))
  host.initWait = { clock: manualClock(), ms: MAIN_INIT_MS }
  await host.start()
  expect(w.audit).not.toContain('main_sdk_init_failed')
  expect(w.audit).toContain('main_sdk_start_refused')
  expect(host.status().phase).not.toBe('waiting_to_restart')
  await host.stop()
})

it('a resume dialog the CLI raises while Main starts is answered cancelled (no turn to ask in), and the start goes on', async () => {
  const w = world()
  let answer: unknown
  const host = new MainSdkHost(w.deps, w.home, (options) => {
    const child = w.sdk.queryFn(options)
    const real = child.initializationResult.bind(child)
    child.initializationResult = async () => {
      // the CLI asks before it answers initialize on a long-idle, large session (SDK: request_user_dialog, kind resume_return)
      answer = await options.options?.onUserDialog?.(
        { dialogKind: 'resume_return', payload: { sessionAgeMinutes: 5000, estimatedTokens: 900000 } },
        { signal: new AbortController().signal, requestId: 'req-1' },
      )
      return real()
    }
    return child
  })
  await host.start()
  expect(answer).toEqual({ behavior: 'cancelled' })
  expect(w.audit).not.toContain('main_sdk_init_failed')
  expect(host.status().phase).toBe('running')
  await host.stop()
})

// The `/` list of the app's picker: Main's host writes the command list its session has (session/sdk-main-inventory.ts)
const listedNames = (w: ReturnType<typeof world>) =>
  (readMainInventory(w.home, w.host['epoch'])?.commands ?? []).map((c) => c.name)
const listed = async (w: ReturnType<typeof world>, name: string, want = true) => {
  for (let i = 0; i < 50 && listedNames(w).includes(name) !== want; i++) await flush()
  return listedNames(w).includes(name)
}

it('shares the SDK’s command list: a skill the fake SDK lists is in Main’s inventory as a skill row', async () => {
  const w = world(true, { commands: [{ name: 'compact' }, { name: 'mine-this', description: 'My skill' }] })
  await w.host.attachOrStart(true)
  expect(await listed(w, 'mine-this')).toBe(true)
  const row = readMainInventory(w.home, w.host['epoch'])?.commands.find((c) => c.name === 'mine-this')
  expect(row).toMatchObject({ source: 'user', route: 'message', description: 'My skill' })
  expect(listedNames(w).filter((n) => n === 'compact')).toHaveLength(1) // the SDK's compact and the fixed one are one row
  await w.host.stop({ quiet: true })
})

it('refreshes the shared list when the SDK pushes a new one (commands_changed)', async () => {
  const w = world(true, { commands: [{ name: 'mine-this' }] })
  await w.host.attachOrStart(true)
  expect(await listed(w, 'mine-this')).toBe(true)
  w.sdk.last().say({
    type: 'system',
    subtype: 'commands_changed',
    commands: [{ name: 'mine-that', description: 'Found in a subfolder', argumentHint: '' }],
  } as never)
  expect(await listed(w, 'mine-that')).toBe(true)
  expect(listedNames(w)).not.toContain('mine-this') // the push replaces the list
  await w.host.stop({ quiet: true })
})

/** Ends Main's child and starts the next one, whose own command fetch goes as `fetch` says. */
const restartWithFetch = async (w: ReturnType<typeof world>, fetch: () => Promise<never>) => {
  const old = w.sdk.last()
  w.sdkOpts.commands = undefined // the next child's start brings no list either: it has to be asked
  const query = w.host['queryFn']
  Object.assign(w.host, {
    queryFn: (args: Parameters<typeof query>[0]) => Object.assign(query(args), { supportedCommands: fetch }),
  })
  old.exit(1)
  for (let i = 0; i < 50 && w.host.status().phase !== 'waiting_to_restart'; i++) await flush()
  await w.advance(60)
  for (let i = 0; i < 50 && w.host.status().phase !== 'running'; i++) await flush()
  expect(w.sdk.last()).not.toBe(old)
  expect(w.host.status().phase).toBe('running')
}
const turn = async (w: ReturnType<typeof world>) => {
  const say = (m: unknown) => w.sdk.last().say(m as never)
  say({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [] } })
  say({ type: 'result', subtype: 'success', session_id: w.id })
  await flush()
}

it('a restarted Main never shares the list of the child before it while its own is still being fetched (#2030)', async () => {
  const w = world(true, { commands: [{ name: 'gone-now' }] })
  await w.host.attachOrStart(true)
  expect(await listed(w, 'gone-now')).toBe(true)
  await restartWithFetch(w, () => new Promise<never>(() => {}))
  expect(listedNames(w)).not.toContain('gone-now')
  await turn(w)
  expect(listedNames(w)).not.toContain('gone-now')
  await w.host.stop({ quiet: true })
})

it('a restarted Main whose command fetch fails shares the built-in commands in place of the old list, on every turn (#2030)', async () => {
  const w = world(true, { commands: [{ name: 'gone-now' }] })
  await w.host.attachOrStart(true)
  expect(await listed(w, 'gone-now')).toBe(true)
  await restartWithFetch(w, () => {
    throw new Error('the session is closed')
  })
  expect(w.audit).toContain('main_commands_share_failed')
  // the relay and the phone keep the last list they were sent, so saying nothing would leave the old one in the picker
  expect(listedNames(w)).toContain('compact')
  expect(listedNames(w)).not.toContain('gone-now')
  await turn(w)
  expect(listedNames(w)).toContain('compact')
  expect(listedNames(w)).not.toContain('gone-now')
  await w.host.stop({ quiet: true })
})

it('a failed fetch later in the same run keeps the list this child already shared (#2030)', async () => {
  const w = world(true, { commands: [{ name: 'mine-this' }] })
  await w.host.attachOrStart(true)
  expect(await listed(w, 'mine-this')).toBe(true)
  Object.assign(w.sdk.last(), {
    supportedCommands: () => {
      throw new Error('no')
    },
  })
  w.sdk.last().init()
  await flush()
  expect(w.audit).toContain('main_commands_share_failed')
  expect(listedNames(w)).toContain('mine-this')
  await turn(w)
  expect(listedNames(w)).toContain('mine-this')
  await w.host.stop({ quiet: true })
})

it('keeps the shared list valid for the bridge once a turn has started and ended (#1772)', async () => {
  const w = world(true, { commands: [{ name: 'mine-this' }] })
  await w.host.attachOrStart(true)
  expect(await listed(w, 'mine-this')).toBe(true)
  const before = w.host['epoch']
  w.sdk
    .last()
    .say({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [] } } as never)
  w.sdk.last().say({ type: 'result', subtype: 'success', session_id: w.id })
  await flush()
  expect(w.host['epoch']).not.toBe(before) // the turn renewed the epoch
  expect(listedNames(w)).toContain('mine-this') // and the list under the new epoch is still there
  await w.host.stop({ quiet: true })
})

it('shares the init message’s names when the session cannot be asked for its list', async () => {
  const w = world(true, { commands: [{ name: 'mine-this' }] })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(await listed(w, 'mine-this')).toBe(true) // the start's own write lands first
  ;(child as unknown as { supportedCommands: () => Promise<never> }).supportedCommands = () =>
    Promise.reject(new Error('no'))
  rmSync(join(w.home, 'run/main-sdk-inventory')) // what the start wrote is gone: only the init message's names can bring it back
  expect(listedNames(w)).toEqual([])
  child.init()
  expect(await listed(w, 'mine-this')).toBe(true)
  await w.host.stop({ quiet: true })
})

it('a skill typed for Main goes into the SDK stream as its own slash command, not as inbox text', async () => {
  const w = world(true, { commands: [{ name: 'mine-this' }] })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  w.host['reply'].ms = 30 // the fake CLI says nothing back
  expect(await mainCommand(w, '/mine-this the report')).toMatchObject({ ok: true })
  expect(JSON.stringify(child.inputs)).toContain('/mine-this the report')
  await w.host.stop({ quiet: true })
})

// /model x and /effort x on Main: the live session and the saved value (supervisor.json `main_flags`, never `args`) change together
const fileOf = (w: ReturnType<typeof world>) =>
  JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')) as {
    args?: string[]
    main_flags?: { model?: string; effort?: string }
  }
const savedCfg = (w: ReturnType<typeof world>) => {
  const cfg = readSupervisorConfig(w.home, w.home)
  if ('error' in cfg) throw new Error(cfg.error)
  return cfg
}

it('/model x on Main sets the live model, saves it, and a restart keeps it without a model_changed restart', async () => {
  const w = world(true)
  w.cfg.args = ['--model=opus', '--effort=high', '--dangerously-load-development-channels', 'server:talos-app']
  w.save()
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(child.options.model).toBe('opus')
  expect(await mainCommand(w, '/model sonnet')).toEqual({
    ok: true,
    text: 'Set model to sonnet. It stays set across restarts.',
  })
  expect(child.models).toEqual(['sonnet'])
  expect(child.inputs).toHaveLength(0) // nothing was typed into Main
  expect(fileOf(w).main_flags).toEqual({ model: 'sonnet' })
  expect(fileOf(w).args).toEqual(w.cfg.args) // the owner's arguments are never rewritten
  expect(lastFlagValue(savedCfg(w).args, '--model')).toBe('sonnet')
  await w.advance(10)
  expect(w.host.turnIdle()).toBe(true) // the watcher really looked: the turn is idle, and still it sees no difference
  expect(w.audit).not.toContain('main_sdk_model_changed')
  expect(w.sdk.children).toHaveLength(1)
  await w.host.stop({ quiet: true })
  const again = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await again.start()
  expect(w.sdk.children).toHaveLength(2)
  expect(w.sdk.last().options.model).toBe('sonnet')
  await again.stop({ quiet: true })
})

it('/model default on Main drops the saved model and does not restart Main', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect((await mainCommand(w, '/model default')).ok).toBe(true)
  expect(child.models).toEqual([undefined])
  expect(fileOf(w).main_flags).toEqual({ model: 'default' })
  expect(lastFlagValue(savedCfg(w).args, '--model')).toBeUndefined() // the owner's own --model sonnet is overridden
  await w.advance(10)
  expect(w.host.turnIdle()).toBe(true)
  expect(w.audit).not.toContain('main_sdk_model_changed')
  expect(w.sdk.children).toHaveLength(1)
  await w.host.stop({ quiet: true })
})

it('/model x on Main refuses a value that is not a model name and leaves the saved file as it was', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  const before = readFileSync(join(w.home, 'supervisor.json'), 'utf8')
  for (const line of ['/model $(id)', '/model sonnet opus', '/model ../x']) {
    expect(await mainCommand(w, line)).toEqual({ ok: false, text: 'Pick a model, such as /model sonnet.' })
  }
  expect(child.models).toEqual([])
  expect(readFileSync(join(w.home, 'supervisor.json'), 'utf8')).toBe(before)
  await w.host.stop({ quiet: true })
})

it('/model x on Main puts the live model back when the value cannot be saved', async () => {
  const w = world(true)
  w.deps.saveFlag = () => {
    throw new Error('disk full')
  }
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect((await mainCommand(w, '/model haiku')).ok).toBe(false)
  expect(child.models).toEqual(['haiku', 'sonnet']) // the saved model (sonnet) is set again
  expect(fileOf(w).main_flags).toBeUndefined()
  await w.host.stop({ quiet: true })
})

it('/model x on Main that saved but could not read the file back keeps the saved model and says it is set (#1550)', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  const read = w.deps.config
  const save = w.deps.saveFlag
  w.deps.saveFlag = (flag, value) => {
    save?.(flag, value)
    w.deps.config = () => ({ error: 'unreadable' }) // the read right after the write fails
  }
  expect((await mainCommand(w, '/model haiku')).ok).toBe(true)
  expect(child.models).toEqual(['haiku']) // the live model is not put back
  expect(fileOf(w).main_flags).toEqual({ model: 'haiku' })
  w.deps.config = read // the file reads again: Main is already on the saved model, so no restart
  await w.advance(10)
  expect(w.audit).not.toContain('main_sdk_model_changed')
  expect(w.sdk.children).toHaveLength(1)
  await w.host.stop({ quiet: true })
})

it('/model x on Main saves nothing when Main restarted while the model was being changed', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  const set = child.setModel.bind(child)
  child.setModel = async (m?: string) => {
    await set(m)
    await w.host.stop({ quiet: true }) // another run takes over before the answer
  }
  // the host's own answer (the request file would never be answered once the run is gone)
  expect((await w.host['answerCommand'](child as never, '/model haiku')).ok).toBe(false)
  expect(fileOf(w).main_flags).toBeUndefined()
})

it('/effort x on Main sets the live effort, saves it, and a restart starts with it', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(child.options.effort).toBe('high')
  expect(await mainCommand(w, '/effort max')).toEqual({
    ok: true,
    text: 'Set effort to max. It stays set across restarts.',
  })
  expect(child.flagSettings).toEqual([{ effortLevel: 'max' }])
  expect(fileOf(w).main_flags).toEqual({ effort: 'max' })
  expect(fileOf(w).args).toEqual(w.cfg.args)
  expect(lastFlagValue(savedCfg(w).args, '--effort')).toBe('max')
  expect(await mainCommand(w, '/effort turbo')).toEqual({
    ok: false,
    text: 'Pick an effort level: low, medium, high, xhigh, max or auto.',
  })
  expect(child.flagSettings).toHaveLength(1)
  await w.host.stop({ quiet: true })
  const again = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await again.start()
  expect(w.sdk.last().options.effort).toBe('max')
  await again.stop({ quiet: true })
})

it('a bare /model on Main says the saved model and that it stays, not the CLI’s "this session only" (#1706)', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  expect((await mainCommand(w, '/model sonnet')).ok).toBe(true)
  const said = await mainCommand(w, '/model')
  expect(said.text).toContain('sonnet')
  expect(said.text).toContain('after a restart')
  expect(said.text).not.toContain('this session only')
  await w.host.stop({ quiet: true })
})

it('a bare /model on Main with nothing saved names the model the CLI runs, and after /model default no stale one (#1706)', async () => {
  const w = world(true)
  w.cfg.args = ['--dangerously-load-development-channels', 'server:talos-app']
  w.save()
  await w.host.attachOrStart(true)
  w.sdk.last().say({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' } as never)
  const first = await mainCommand(w, '/model')
  expect(first.text).toContain('claude-opus-5-5')
  expect(first.text).toContain('Nothing is saved')
  expect(first.text).not.toContain('this session only')
  expect((await mainCommand(w, '/model sonnet')).ok).toBe(true)
  expect((await mainCommand(w, '/model')).text).toContain('Main keeps it after a restart')
  const dflt = await mainCommand(w, '/model default')
  expect(dflt.text).not.toContain('stays set across restarts')
  const after = await mainCommand(w, '/model')
  expect(after.text).toContain('the default')
  expect(after.text).not.toContain('claude-opus-5-5')
  expect(after.text).toContain('last used')
  await w.host.stop({ quiet: true })
})

it('a start whose model is not text leaves no made-up model name for /model to show (#2046)', async () => {
  const w = world(true)
  w.cfg.args = ['--dangerously-load-development-channels', 'server:talos-app']
  w.save()
  await w.host.attachOrStart(true)
  w.sdk.last().say({ type: 'system', subtype: 'init', model: { id: 'claude-opus-5-5' } } as never)
  const bare = await mainCommand(w, '/model')
  expect(bare.text).toContain('the default')
  expect(bare.text).not.toContain('object')
  await w.host.stop({ quiet: true })
})

it('/effort x on Main puts the live effort back when the value cannot be saved, and /effort auto drops the saved one', async () => {
  const w = world(true)
  const save = w.deps.saveFlag
  w.deps.saveFlag = () => {
    throw new Error('disk full')
  }
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect((await mainCommand(w, '/effort max')).ok).toBe(false)
  expect(child.flagSettings).toEqual([{ effortLevel: 'max' }, { effortLevel: 'high' }]) // the saved level (high) is applied again
  expect(fileOf(w).main_flags).toBeUndefined()
  w.deps.saveFlag = save
  expect((await mainCommand(w, '/effort auto')).ok).toBe(true)
  expect(child.flagSettings.at(-1)).toEqual({ effortLevel: null })
  expect(lastFlagValue(savedCfg(w).args, '--effort')).toBeUndefined()
  await w.host.stop({ quiet: true })
})

it('a saved /model keeps the owner’s own arguments and rides on top of them; a bad stored value is ignored', () => {
  const w = world(true)
  const read = (flags: unknown) => {
    writeFileSync(join(w.home, 'supervisor.json'), JSON.stringify({ ...w.cfg, main_flags: flags }))
    return savedCfg(w).args
  }
  const args = read({ model: 'opus', effort: 'max' })
  expect(lastFlagValue(args, '--model')).toBe('opus')
  expect(lastFlagValue(args, '--effort')).toBe('max')
  expect(args).toContain('--rc') // the rest of the owner's arguments are as they were
  expect(args).toContain('server:talos-app')
  expect(read({ model: 'a b;c', effort: 'turbo' })).toEqual(w.cfg.args) // nothing unchecked reaches the arguments
  expect(read('x')).toEqual(w.cfg.args)
})

it('a saved /model or /effort that overrides a flag the owner wrote in args is said once (#1550)', () => {
  const w = world(true)
  writeFileSync(join(w.home, 'supervisor.json'), JSON.stringify({ ...w.cfg, main_flags: { model: 'opus-warn-test' } }))
  const said: string[] = []
  const read = () => readSupervisorConfig(w.home, w.home, undefined, (m) => said.push(m))
  read()
  read() // read again on every tick: not said again
  expect(said).toHaveLength(1)
  expect(said[0]).toContain('main_flags')
  expect(said[0]).toContain('--model sonnet')
  expect(said[0]).toContain('opus-warn-test')
  // nothing to say when args carries no such flag or the saved value is the one in args
  said.length = 0
  writeFileSync(join(w.home, 'supervisor.json'), JSON.stringify({ ...w.cfg, main_flags: { model: 'sonnet' } }))
  read()
  expect(said).toEqual([])
})

it('on a Mac-style home a saved /model never pins desktop.json’s permission mode into supervisor.json', async () => {
  const w = world(true)
  delete (w.cfg as { args?: string[] }).args
  w.save()
  const desktop = join(w.home, 'desktop-test.json')
  const mode = (m: string) =>
    writeFileSync(desktop, JSON.stringify({ agent_dir: w.home, args: [`--permission-mode=${m}`] }))
  w.deps.config = () => readSupervisorConfig(w.home, w.home, desktop, () => {})
  mode('plan')
  const cfgNow = () => {
    const c = w.deps.config()
    if ('error' in c) throw new Error(c.error)
    return c
  }
  expect(cfgNow().args).toContain('--permission-mode=plan')
  await w.host.attachOrStart(true)
  expect((await mainCommand(w, '/model sonnet')).ok).toBe(true)
  expect(fileOf(w)).not.toHaveProperty('args')
  mode('acceptEdits') // the app's setting changes later
  const args = cfgNow().args
  expect(args).toContain('--permission-mode=acceptEdits')
  expect(args).not.toContain('--permission-mode=plan')
  expect(lastFlagValue(args, '--model')).toBe('sonnet')
  await w.host.stop({ quiet: true })
})

it('withFlagValue replaces every use of a flag, keeps the rest, and stays before a --', () => {
  const args = ['--model', 'opus', '--rc', '--model=haiku', '--append-system-prompt', '--model', '--', 'prompt']
  const out = withFlagValue(args, '--model', 'sonnet')
  expect(lastFlagValue(out, '--model')).toBe('sonnet')
  expect(out).toEqual(['--rc', '--append-system-prompt', '--model', '--model', 'sonnet', '--', 'prompt'])
  expect(withFlagValue(['--effort=high', '--rc'], '--effort', null)).toEqual(['--rc'])
  expect(withFlagValue(['--rc'], '--effort', 'max')).toEqual(['--rc', '--effort', 'max'])
})

// MCP sign-in through the real host path (review R1-5, R1-7, R1-1): the request goes through the real channel (a file under run/ that no
// session can read), the host's tick() takes it, and the answer carries the page address and the status. The host lists the servers that
// need a sign-in, by name and configured host, with no address.
const SIGNIN_PAGE = `https://auth.example.com/authorize?client_id=x&redirect_uri=${encodeURIComponent('http://localhost:3118/callback')}&state=st4te`
const SIGNIN_BACK = 'http://localhost:3118/callback?code=c0de&state=st4te'

it('signs in to a server through the host: start answers the page address, complete hands it over and reconnects (R1-5)', async () => {
  const w = world(true, {
    mcp: [{ name: 'docs', status: 'needs-auth', config: { type: 'http', url: 'https://mcp.example.com/v1/sse?k=1' } }],
    signIn: { authUrl: SIGNIN_PAGE },
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  const started = await mainCommand(w, '/mcp signin docs')
  expect(started).toMatchObject({ ok: true, url: SIGNIN_PAGE })
  const done = await mainCommand(w, `/mcp signin-done docs ${SIGNIN_BACK}`)
  expect(done).toMatchObject({ ok: true, status: 'connected' })
  expect(child.signInCalls).toEqual(['authenticate:docs', 'submit:docs', 'reconnect:docs'])
  expect(child.inputs).toHaveLength(0)
  // the request and the answer sat in files no session can read
  expect(existsSync(join(w.home, 'sdk-host-requests', '.main-command'))).toBe(false)
  await w.host.stop({ quiet: true })
})

it('a paste that is not the redirect of the started sign-in never reaches the SDK (R1-6 at the host)', async () => {
  const w = world(true, {
    mcp: [{ name: 'docs', status: 'needs-auth' }],
    signIn: { authUrl: SIGNIN_PAGE },
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  await mainCommand(w, '/mcp signin docs')
  const wrong = await mainCommand(w, '/mcp signin-done docs http://localhost:9999/callback?code=c0de&state=st4te')
  expect(wrong.ok).toBe(false)
  expect(child.signInCalls).toEqual(['authenticate:docs'])
  await w.host.stop({ quiet: true })
})

it('at init the host lists the servers that need a sign-in, with their configured host and no address (R1-7)', async () => {
  const w = world(true, {
    mcp: [
      { name: 'docs', status: 'needs-auth', config: { type: 'http', url: 'https://mcp.example.com/v1/sse?k=secret' } },
      { name: 'files', status: 'connected' },
    ],
    signIn: { authUrl: SIGNIN_PAGE },
  })
  await w.host.attachOrStart(true)
  w.sdk.last().init()
  await flush()
  await flush()
  const raw = readFileSync(join(w.home, 'run', 'mcp-signin-needs'), 'utf8')
  expect(JSON.parse(raw).servers).toEqual([{ name: 'docs', host: 'mcp.example.com' }])
  expect(raw).not.toContain('secret')
  expect(raw).not.toContain('authorize')
  expect(w.sdk.last().signInCalls).toEqual([]) // no sign-in was asked for: only the owner's signed start does that
  await w.host.stop({ quiet: true })
  expect(existsSync(join(w.home, 'run', 'mcp-signin-needs'))).toBe(false) // gone with the run
})

// Tools the owner added from the app (src/mcp-added/): Main's SDK options carry them beside talos-app, and a change reaches the live query.
const addedTools = (home: string, names: string[]) =>
  writeJsonAtomic(join(home, 'mcp-added.json'), {
    v: 1,
    servers: names.map((name) => ({ name, type: 'http', url: `https://tools.example.test/${name}`, headers: {} })),
  })

it('Main starts without the added tools (their keys would show in the command line) and gets them from setMcpServers once it is up', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  const SECRET = 'sk' + '-example-start-not-real-4242'
  writeJsonAtomic(join(w.home, 'mcp-added.json'), {
    v: 1,
    servers: [
      {
        name: 'example-notes',
        type: 'http',
        url: 'https://tools.example.test/example-notes',
        headers: { Authorization: `Bearer ${SECRET}` },
      },
    ],
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  const o = child.options as Options
  expect(Object.keys(o.mcpServers ?? {})).toEqual(['talos-app'])
  expect(JSON.stringify({ ...o, mcpServers: undefined })).not.toContain(SECRET)
  expect(JSON.stringify(Object.keys(o.mcpServers ?? {}))).not.toContain('example-notes')
  expect(o.strictMcpConfig).toBe(false)
  await w.advance(1)
  await flush()
  await w.advance(1)
  expect(child.mcpSets).toHaveLength(1)
  expect(Object.keys(child.mcpSets[0] ?? {}).sort()).toEqual(['example-notes', 'talos-app'])
  expect(child.mcpSets[0]?.['example-notes']).toMatchObject({ headers: { Authorization: `Bearer ${SECRET}` } })
  await w.host.stop({ quiet: true })
})

it('a change to the added tools reaches the running Main once, with talos-app kept, and a failure is told by name', async () => {
  const w = world(true, { setMcpServers: { errors: { 'example-files': 'it did not start' } } })
  const said: string[] = []
  w.deps.tell = (e) => {
    if (e.kind === 'sdk_line') said.push(e.text)
  }
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  await w.advance(1)
  expect(child.mcpSets).toHaveLength(0)
  addedTools(w.home, ['example-notes', 'example-files'])
  await w.advance(1)
  await flush()
  await w.advance(1)
  expect(child.mcpSets).toHaveLength(1)
  expect(Object.keys(child.mcpSets[0] ?? {}).sort()).toEqual(['example-files', 'example-notes', 'talos-app'])
  expect(said).toEqual(['Main could not start these tools: example-files. Check them under Add a tool.'])
  expect(w.auditFields.find((f) => f.event === 'main_added_mcp')).toMatchObject({ failed: 'example-files' })
  await w.host.stop({ quiet: true })
})

it('Main with an explicit MCP file is never set live (its talos-app comes from the file)', async () => {
  const w = world()
  const file = join(w.home, 'mcp.json')
  writeJsonAtomic(file, { mcpServers: { 'talos-app': { command: 'owner-bridge' } } })
  w.cfg.args.push('--mcp-config', file)
  w.save()
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  addedTools(w.home, ['example-notes'])
  await w.advance(1)
  await flush()
  await w.advance(1)
  expect(child.mcpSets).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

it('named Remote Control does not prevent SDK startup', async () => {
  const w = world()
  w.cfg.args.push('--remote-control', 'workstation')
  w.save()
  try {
    await w.host.start()
    expect(w.host.status().phase).toBe('running')
  } finally {
    await w.host.stop()
  }
})

it('starts SDK Main with two directories in one add-dir argument', async () => {
  const w = world()
  const dirs = ['notes', 'reports'].map((name) => join(w.home, name))
  for (const dir of dirs) mkdirSync(dir)
  w.cfg.args = ['--add-dir', ...dirs]
  w.save()
  try {
    await w.host.start()
    expect(w.host.status()).toMatchObject({ phase: 'running' })
  } finally {
    await w.host.stop()
  }
})

it('keeps a null thread entry from crashing fleet runtime selection', async () => {
  const w = world()
  const config = loadExampleConfig('default')
  const lead = config.threads.find((thread) => thread.id === config.default_thread)!
  lead.session_opts = { model: 'sonnet', idle_park_min: 30, ...lead.session_opts, fleet_lead: true }
  writeJsonAtomic(join(w.home, 'config.json'), config)
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'cli' })
  writeJsonAtomic(join(w.home, 'config.json'), { ...config, threads: [null, ...config.threads] })
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'cli' })
})

it('a turn cut by a restart is continued even when the CLI takes six minutes to load the conversation', async () => {
  const w = world()
  await haltMidTurn(w)
  // the next supervisor starts right away; loading the long conversation takes six minutes (MAIN_INIT_MS's own example)
  const slow: typeof w.sdk.queryFn = (a) => {
    const q = w.sdk.queryFn(a)
    const real = q.initializationResult.bind(q)
    q.initializationResult = async () => {
      const r = await real()
      await w.advance(6 * 60)
      return r
    }
    return q
  }
  const next = new MainSdkHost(w.deps, w.home, slow)
  await next.start()
  await flush()
  expect(continued(w)).toBe(true)
  await next.stop({ quiet: true })
})

// ---- the reply debt at the end of Main's turn (#2058) ----
const OWNER_MSG = { trust: 'owner', kind: 'text' }
const armMain = (w: ReturnType<typeof world>, id: string, thread = 'general') =>
  withDebt(
    w.home,
    () => w.deps.wallMs(),
    (d) => d.arm('main', thread, id, 'Is the Ferris Quay boat booked?', OWNER_MSG),
    false,
  )
const debtState = (w: ReturnType<typeof world>, id: string) =>
  withDebt(
    w.home,
    () => w.deps.wallMs(),
    (d) => d.get(id)?.state,
    undefined,
  )
const settleMain = (w: ReturnType<typeof world>, thread = 'general') =>
  withDebt(
    w.home,
    () => w.deps.wallMs(),
    (d) => d.settle(thread),
    0,
  )
async function endTurn(w: ReturnType<typeof world>, over: Record<string, unknown> = {}) {
  w.sdk.last().say({
    type: 'result',
    subtype: 'success',
    uuid: crypto.randomUUID(),
    session_id: w.id,
    is_error: false,
    usage: { input_tokens: 9, output_tokens: 3 },
    ...over,
  } as never)
  await flush()
  await flush()
}
const typedLines = (w: ReturnType<typeof world>) => JSON.stringify(w.sdk.last().inputs)

it('a turn that read an owner message and ended without answering is given one more pass, then one row (#2058)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_one')
  await endTurn(w)
  expect(debtState(w, 'm_one')).toBe('nudged')
  expect(typedLines(w)).toContain('call no_answer instead')
  const typed = w.sdk.last().inputs.length
  await endTurn(w) // the extra pass also ended without an answer
  expect(debtState(w, 'm_one')).toBe('due')
  expect(w.sdk.last().inputs.length).toBe(typed) // never a second nudge
  expect(w.audit).toContain('reply_debt_due')
  await w.host.stop({ quiet: true })
})

it('an answered message is not nudged, and a reply in the extra pass settles it (#2058)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_two')
  settleMain(w)
  await endTurn(w)
  expect(w.sdk.last().inputs).toHaveLength(0)
  armMain(w, 'm_three')
  await endTurn(w)
  expect(debtState(w, 'm_three')).toBe('nudged')
  settleMain(w) // the reply (or no_answer) came during the extra pass
  await endTurn(w)
  expect(debtState(w, 'm_three')).toBe('answered')
  expect(w.audit).not.toContain('reply_debt_due')
  await w.host.stop({ quiet: true })
})

it('an empty task-notification result and a failed "success" are not turn ends for the debt (#2058)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_four')
  await endTurn(w, { origin: { kind: 'task-notification' }, num_turns: 0, result: '' })
  await endTurn(w, { is_error: true, api_error_status: 500, terminal_reason: 'api_error' })
  expect(debtState(w, 'm_four')).toBe('open')
  expect(w.sdk.last().inputs).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

it('a newer owner message already waiting wins: no nudge, the debt stays for the next end (#2058)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_five')
  raiseMainWake(w.home)
  await endTurn(w)
  expect(debtState(w, 'm_five')).toBe('open')
  expect(typedLines(w)).not.toContain('no_answer')
  await w.host.stop({ quiet: true })
})

it('a sub-agent still running at the result holds the extra pass until it ends; then the quiet check gives it (#2058)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_six')
  const child = w.sdk.last()
  child.say({ type: 'system', subtype: 'init', session_id: w.id, uuid: crypto.randomUUID() } as never)
  child.say({
    type: 'system',
    subtype: 'task_started',
    task_id: 'a1',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'a made-up job',
    tool_use_id: 'tool-a1',
    uuid: crypto.randomUUID(),
    session_id: w.id,
  } as never)
  await flush()
  await endTurn(w)
  await w.host.tick()
  await flush()
  expect(debtState(w, 'm_six')).toBe('open') // held: nothing typed while the sub-agent runs
  expect(child.inputs).toHaveLength(0)
  child.say({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'a1',
    status: 'completed',
    uuid: crypto.randomUUID(),
    session_id: w.id,
  } as never)
  await flush()
  await w.host.tick()
  await flush()
  expect(debtState(w, 'm_six')).toBe('nudged')
  expect(typedLines(w)).toContain('call no_answer instead')
  await w.host.stop({ quiet: true })
})

it('a message of an archived thread is given up without a nudge (#2058)', async () => {
  const w = world()
  writeFileSync(
    join(w.home, 'config.json'),
    JSON.stringify({ threads: [{ id: 'old-boat', name: 'Old boat', archived: true }] }),
  )
  await w.host.start()
  armMain(w, 'm_seven', 'old-boat')
  await endTurn(w)
  expect(debtState(w, 'm_seven')).toBe('abandoned')
  expect(w.sdk.last().inputs).toHaveLength(0)
  await w.host.stop({ quiet: true })
})

it('a turn that ends while Main is being stopped for a planned stop or an update is not nudged (#2058 R1-4)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_eight')
  w.sdk
    .last()
    .say({ type: 'assistant', parent_tool_use_id: null, uuid: crypto.randomUUID(), message: { content: [] } } as never)
  await flush()
  w.host.halt() // the planned stop waits for the turn that is running to end
  await endTurn(w)
  expect(w.sdk.last().inputs).toHaveLength(0)
  expect(debtState(w, 'm_eight')).toBe('open')
  await w.host.idle()
})

it('a Stop whose result starts the queued next turn does not keep the stop flag for a later message (#2058 R1-6)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_nine')
  w.sdk
    .last()
    .say({ type: 'assistant', parent_tool_use_id: null, uuid: crypto.randomUUID(), message: { content: [] } } as never)
  await flush()
  raiseMainWake(w.home) // a newer owner message: the tick queues the pointer behind the running turn
  await w.host.tick()
  ;(w.host as unknown as { debt: { interrupted: (busy: boolean, then: () => void) => void } }).debt.interrupted(
    true,
    () => {},
  )
  await endTurn(w) // the stopped turn ends; the queued pointer's turn is already running
  expect(debtState(w, 'm_nine')).toBe('abandoned')
  armMain(w, 'm_ten') // read in the next turn, left unanswered
  await endTurn(w)
  expect(debtState(w, 'm_ten')).toBe('nudged')
  expect(typedLines(w)).toContain('call no_answer instead')
  await w.host.stop({ quiet: true })
})

it('Main: a session cut between its sign-in line and its result leaves no mark for the next session', async () => {
  const w = world()
  const events: Array<{ text?: string }> = []
  w.deps.tell = (e) => events.push(e as { text?: string })
  w.deps.authExpired = () => 'card'
  await w.host.start()
  w.sdk.last().say({ type: 'assistant', error: 'authentication_failed', message: { content: [] } })
  await flush()
  await w.host.stop()
  await w.host.start()
  w.sdk.last().say({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    terminal_reason: 'completed',
    result: 'Invalid API key',
    errors: [],
  })
  await flush()
  expect(events.filter((e) => e.text?.includes('stopped'))).toHaveLength(1)
  await w.host.stop()
})

it('Main: a background task result does not clear the usage limit of the turn it lands in (#2046)', async () => {
  const w = world()
  const events: unknown[] = []
  w.deps.tell = (e) => events.push(e)
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  expect(w.host.turnIdle()).toBe(false) // the owner's turn is in flight
  const background = { type: 'result', subtype: 'success', is_error: false, origin: { kind: 'task-notification' } }
  w.sdk.last().say(rejected(Math.floor(w.deps.wallMs() / 1000) + 4 * 3600))
  w.sdk.last().say({ ...background, uuid: 'background-1', result: 'A background task finished.' })
  w.sdk.last().say({ ...background, uuid: 'background-2', result: 'Another one finished.' })
  await flush()
  expect(sdkLines(events)).toEqual([])
  w.sdk.last().say(rate429)
  await flush()
  const [line, ...more] = sdkLines(events)
  expect(more).toEqual([])
  expect(line).toContain('5-hour limit is reached')
  expect(line).not.toContain('in a minute')
  // the turn's own result still ends the mark
  w.sdk.last().say(rate429)
  await flush()
  expect(sdkLines(events)[1]).toContain('in a minute')
  await w.host.stop()
})

it("Main: a background task's failed result or a subagent's tool result in an outage does not bring the notice again (#2046)", async () => {
  const w = world()
  const events: Array<{ kind: string; text?: string }> = []
  w.deps.tell = (e) => events.push(e as never)
  await w.host.start()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  const t0 = w.deps.now()
  const notices = () => events.filter((e) => e.text?.includes("Can't reach Claude")).length
  const between = [
    { type: 'result', subtype: 'success', is_error: true, origin: { kind: 'task-notification' }, uuid: 'background-1' },
    {
      type: 'user',
      parent_tool_use_id: 'toolu_1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'ok' }] },
    },
  ]
  w.sdk.last().say(retry(null))
  await flush()
  for (const [i, msg] of between.entries()) {
    w.advanceTo(t0 + 100 * i + 61)
    await w.host.tick()
    w.sdk.last().say(msg as never)
    w.sdk.last().say(retry(null, i + 2))
    await flush()
  }
  w.advanceTo(t0 + 400)
  await w.host.tick()
  expect(notices()).toBe(1)
  await w.host.stop()
})

it('Main: a background task result between the sign-in line and the foreground result does not use up the mark', async () => {
  const w = world()
  const events: Array<{ text?: string }> = []
  w.deps.tell = (e) => events.push(e as { text?: string })
  w.deps.authExpired = () => 'card'
  await w.host.start()
  const child = w.sdk.last()
  raiseMainWake(w.home)
  await w.host.tick()
  await flush()
  expect(w.host.turnIdle()).toBe(false) // the owner's turn is in flight
  child.say({ type: 'assistant', error: 'authentication_failed', message: { content: [] } })
  await flush()
  child.say({
    type: 'result',
    subtype: 'success',
    result: 'A background task finished.',
    is_error: false,
    num_turns: 1,
    origin: { kind: 'task-notification' },
  })
  await flush()
  child.say({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    terminal_reason: 'completed',
    result: 'Invalid API key',
    errors: [],
  })
  await flush()
  expect(events.filter((e) => e.text?.includes('stopped'))).toEqual([])
  await w.host.stop()
})

const authFailed = { type: 'assistant', error: 'authentication_failed', message: { content: [] } }
const result = (status: number) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: status,
  terminal_reason: 'completed',
  result: 'failed',
  errors: [],
})

it('Main: a second turn in the window, whose sign-in line was not told, still gets its 401 stop line (#1967)', async () => {
  const w = world()
  const events: Array<{ text?: string }> = []
  let first = true
  w.deps.tell = (e) => events.push(e as { text?: string })
  w.deps.authExpired = () => {
    const was = first
    first = false
    return was ? 'card' : null // the window tells one line
  }
  await w.host.start()
  w.sdk.last().say(authFailed)
  w.sdk.last().say(result(401))
  await flush()
  expect(events.filter((e) => e.text?.includes('stopped'))).toEqual([])
  w.sdk.last().say(authFailed) // this turn's line is the window's second: nothing is told
  w.sdk.last().say(result(401))
  await flush()
  expect(events.filter((e) => e.text?.startsWith('Claude could not authenticate'))).toHaveLength(1)
  expect(events.filter((e) => e.text?.includes('stopped'))).toHaveLength(1)
  await w.host.stop()
})

it('Main: a crash after the sign-in line, then an automatic restart, leaves no mark for the next failure (#1967)', async () => {
  const w = world()
  const events: Array<{ text?: string }> = []
  w.deps.tell = (e) => events.push(e as { text?: string })
  w.deps.authExpired = () => 'card'
  await w.host.start()
  w.sdk.last().say(authFailed)
  await flush()
  w.sdk.last().exit(1)
  await flush()
  await w.advance(2)
  await w.host.tick()
  await w.advance(4)
  await w.host.tick()
  expect(w.sdk.children).toHaveLength(2)
  w.sdk.last().say(result(529))
  await flush()
  expect(events.filter((e) => e.text?.includes('stopped') || e.text?.includes('overload')).length).toBeGreaterThan(0)
  await w.host.stop()
})
