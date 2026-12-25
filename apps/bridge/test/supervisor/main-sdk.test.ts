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
  createDeviceKey,
  MAIN_RESTART,
  newId,
  newUlid,
  resolveConfigChanges,
  signOwnerFrame,
} from '@talos-app/protocol'
import { buildCard, FakeRelay, fakeSdkQuery, loadExampleConfig, t, waitFor } from '@talos-app/testkit'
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
  mainSwitchPending,
  raiseMainWake,
} from '../../src/main-wake.ts'
import { readMcpOff, setMcpOff } from '../../src/mcp-off.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { readMainMcpServers } from '../../src/session/main-mcp-servers.ts'
import { askMainCommand } from '../../src/session/sdk-main-command.ts'
import {
  applyControl,
  claimControl,
  readSupervisorConfig,
  saveMainFlag,
  stopMarkerKind,
} from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { MAIN_INIT_MS, MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { ownerRequestPending } from '../../src/supervisor/main-sdk-fs.ts'
import { MainSignInNeed } from '../../src/supervisor/main-sign-in-need.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { checkTakeover, procOf, readBridgePid } from '../../src/supervisor/takeover.ts'
import { lastFlagValue } from '../../src/supervisor/worker-policy.ts'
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
        const answer = await phone.relay.expectFrame('agent.recover.result', (r) => r.control_id === req.control_id, {
          answerTo: req,
        })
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

it('Main switches off a project server the owner did not approve, and leaves an approved one on', async () => {
  const w = mcpScopeWorld({ approved: ['approved'] })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(disabledOf(o)).toEqual(['stranger'])
  expect(disabledOf(o)).not.toContain('approved')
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
it('a card left open before the cut turn began does not stop Main going on; one the turn raised does', () => {
  const w = world()
  const h = openHistory(join(w.home, 'history.sqlite'))
  const add = (id: string, at: string) =>
    h.db.run(
      "INSERT INTO cards (id, thread_id, binding_json, payload_hash, state, origin, risk, created_at, expires_at) VALUES (?, 'general', '{}', 'h', 'pending', 'agent', 'low', ?, '2099-01-01T00:00:00.000Z')",
      [id, at],
    )
  add('c_old', '2026-12-20T00:00:00.000Z')
  expect(ownerRequestPending(w.home, Date.parse('2026-12-24T00:00:00.000Z'))).toBe(false)
  add('c_new', '2026-12-24T00:01:00.000Z')
  expect(ownerRequestPending(w.home, Date.parse('2026-12-24T00:00:00.000Z'))).toBe(true)
  expect(ownerRequestPending(w.home)).toBe(true)
  h.db.close()
})
it('refused sign-in waits for the owner', async () => {
  const w = world(false)
  await w.host.start()
  await w.advance(3600)
  expect(w.host.status().needsYou).toBeDefined()
  expect(w.sdk.children).toHaveLength(1)
  expect(w.sdk.last().inputs).toHaveLength(0)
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

it('goes on with a message the cut turn had read, and does not call it a new one', async () => {
  const w = world()
  await w.host.start()
  const history = openHistory(join(w.home, 'history.sqlite'))
  queueMainInbound(history.db, w.home, { content: 'Order the tickets', meta: { trust: 'owner', kind: 'text' } })
  await w.host.tick()
  claimMainInbound(history.db, undefined, 'reader')
  history.db.run('UPDATE main_inbound SET landed=1')
  history.close()
  w.host.halt()
  await w.host.idle()
  const next = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await next.start()
  await flush()
  const said = JSON.stringify(w.sdk.last().inputs)
  expect(said).toContain('Continue where you left off.')
  expect(said).not.toContain('New messages are waiting')
  await next.stop()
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

it('answers a typed /context for Main in the thread, and types nothing into Main (#1531)', async () => {
  const w = world(true, {
    contextUsage: { totalTokens: 89_000, maxTokens: 400_000, rawMaxTokens: 1_000_000, percentage: 22.25 },
    commands: [{ name: 'context' }],
  })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  expect(await mainCommand(w, '/context')).toHaveProperty('text', 'This conversation is 22% full (89k of 400k tokens).')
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

it(
  'hands a typed client secret to the program Main runs, in Main’s environment, before the sign-in starts (#2121)',
  async () => {
    const w = world(true, { mcp: [{ name: 'docs', status: 'needs-auth' }], signIn: { authUrl: SIGNIN_PAGE } })
    const program = join(w.home, 'claude-stand-in')
    const seen = join(w.home, 'seen')
    const script = (end: string) =>
      writeFileSync(program, `#!/bin/sh\nprintf '%s|%s|%s' "$2" "$HOME" "$MCP_CLIENT_SECRET" > '${seen}'\n${end}\n`, {
        mode: 0o755,
      })
    w.deps.resolveClaude = () => program
    writeJsonAtomic(join(w.home, 'mcp-added.json'), {
      v: 1,
      servers: [
        {
          name: 'docs',
          type: 'http',
          url: 'https://tools.example.test/docs',
          headers: {},
          oauth: { client_id: 'cid', client_secret: 'example-typed' },
        },
      ],
    })
    script('exit 1')
    await w.host.attachOrStart(true)
    const child = w.sdk.last()
    expect(await mainCommand(w, '/mcp signin docs')).toMatchObject({ ok: false })
    expect(child.signInCalls).toEqual([])
    script('exit 0')
    expect(await mainCommand(w, '/mcp signin docs')).toMatchObject({ ok: true, url: SIGNIN_PAGE })
    expect(readFileSync(seen, 'utf8')).toBe(`add-json|${w.home}|example-typed`)
    // the owner removes the tool: Main has its secret cleared within a minute
    writeJsonAtomic(join(w.home, 'mcp-added.json'), { v: 1, servers: [] })
    await w.advance(61)
    await waitFor(() => readFileSync(seen, 'utf8') === `remove|${w.home}|`, t(10_000), 'the clear')
    await w.host.stop({ quiet: true })
  },
  t(35_000),
)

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
  expect(debtState(w, 'm_six')).toBe('open') // the agent is about to be told of the end and to answer (#2484)
  await w.advance(61)
  await flush()
  expect(debtState(w, 'm_six')).toBe('nudged')
  expect(typedLines(w)).toContain('call no_answer instead')
  await w.host.stop({ quiet: true })
})

it('Main starts over while a job holds a message: the owner is told now, the job went with the old run (#2484)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_job')
  const say = (m: Record<string, unknown>) =>
    w.sdk.last().say({ type: 'system', session_id: w.id, uuid: crypto.randomUUID(), ...m } as never)
  say({ subtype: 'init' })
  say({
    subtype: 'task_started',
    task_id: 'b1',
    task_type: 'local_bash',
    is_backgrounded: true,
    description: 'a build',
  })
  await flush()
  await endTurn(w)
  await w.advance(600)
  expect(debtState(w, 'm_job')).toBe('open')
  await w.host.stop({ quiet: true })
  await w.host.start()
  expect(debtState(w, 'm_job')).toBe('due')
  await w.host.stop({ quiet: true })
})

const sleepHours = (w: ReturnType<typeof world>, h: number) => {
  const at = w.deps.wallMs() + h * 3600_000
  w.deps.wallMs = () => at
}
const speaks = async (w: ReturnType<typeof world>) => {
  w.sdk
    .last()
    .say({ type: 'assistant', parent_tool_use_id: null, uuid: crypto.randomUUID(), message: { content: [] } } as never)
  await flush()
}

it('a turn the Mac slept through still gets its extra pass, and an extra pass it slept through its row (#2269)', async () => {
  const w = world()
  await w.host.start()
  await speaks(w)
  armMain(w, 'm_night')
  sleepHours(w, 9)
  const from = Date.now()
  await endTurn(w)
  // the extra pass is typed inside the step's transaction: a second handle there would wait out sqlite's 5 s busy timeout
  expect(Date.now() - from).toBeLessThan(3000) // timing-ok: must stay under the fixed 5 s busy timeout, so it cannot be scaled
  expect(debtState(w, 'm_night')).toBe('nudged')
  expect(typedLines(w)).toContain('call no_answer instead')
  sleepHours(w, 9)
  await endTurn(w)
  expect(debtState(w, 'm_night')).toBe('due')
  await w.host.stop({ quiet: true })
})

const result = (status: number) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: status,
  terminal_reason: 'completed',
  result: 'failed',
  errors: [],
})

it('the reply being written is shown in a file while Main streams it, and the file goes with the turn (#1720)', async () => {
  const w = world()
  await w.host.start()
  const file = join(w.home, 'threads', 'main.reply-live.json')
  const say = (event: unknown) => w.sdk.last().say({ type: 'stream_event', parent_tool_use_id: null, event } as never)
  say({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'toolu_live', name: 'mcp__talos-app__reply' },
  })
  say({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"thread_id":"general","text":"Half an ans' },
  })
  say({ type: 'content_block_stop', index: 0 })
  await flush()
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
    key: 'toolu_live',
    thread: 'general',
    text: 'Half an ans',
  })
  w.sdk.last().say({ type: 'result', subtype: 'success', is_error: false, result: 'done' } as never)
  await flush()
  expect(existsSync(file)).toBe(false)
  await w.host.stop()
})

it(
  'Main: a message queued behind a long command moves it to the background after 3 s; it stays a listed task and Stop reaches it (#1660)',
  async () => {
    const w = world()
    await w.host.start()
    const child = w.sdk.last()
    child.say({
      type: 'assistant',
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      message: {
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'toolu_sleep', name: 'Bash', input: { command: 'sleep 60' } }],
      },
    } as never)
    await flush()
    raiseMainWake(w.home) // a newer owner message: the tick queues the pointer behind the running command
    await w.host.tick()
    await waitFor(() => child.moves.length === 1, 8_000, 'the move') // the host's own 3 s timer, on the real clock
    expect(child.moves).toEqual(['toolu_sleep'])
    expect(w.audit).toContain('main_steer_moved')
    const agents = (w.host as unknown as { agents: { taskCount(): number; stopAll(q: unknown): Promise<unknown> } })
      .agents
    expect(agents.taskCount()).toBe(1) // the moved command is a background task of Main's sheet, as any other
    await agents.stopAll(child)
    expect(child.stoppedTasks).toEqual(['toolu_sleep'])
    await w.host.stop({ quiet: true })
  },
  t(30_000),
)

it("a thread's failed sign-in sets the flag the Mac app reads, and a thread's answer ends it (#304)", async () => {
  const w = world()
  w.deps.signInNeed = new MainSignInNeed(w.home, {
    stamp: () => 'same',
    signedIn: async () => true,
    now: () => w.deps.now(),
    audit: w.deps.audit,
  })
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  const failed = { type: 'assistant', error: 'authentication_failed', message: { content: [] } } as never
  const answered = { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-x' } } as never
  main.threadSignIn(failed) // not on the SDK yet: nothing would read it
  expect(w.deps.signInNeed.status(false)).toEqual({})
  expect(main.signInLine('computer')).toBe('computer_no_menu')
  try {
    await main.attachOrStart(true)
    main.threadSignIn(failed)
    expect(main.status().claudeSignInNeeded).toBe(true)
    main.threadSignIn(answered)
    expect(main.status()).not.toHaveProperty('claudeSignInNeeded')
  } finally {
    main.halt()
    await main.idle()
  }
})

it('the status file says Main needs a sign-in after authentication_failed, until Claude really answers (#2440)', async () => {
  const w = world()
  const published: Array<Record<string, unknown>> = []
  w.deps.publish = (s) => void published.push({ ...s })
  w.deps.signInNeed = new MainSignInNeed(w.home, {
    stamp: () => 'same',
    signedIn: async () => true,
    now: () => w.deps.now(),
    audit: w.deps.audit,
  })
  try {
    await w.host.start()
    expect(published.at(-1)).not.toHaveProperty('claudeSignInNeeded')
    w.sdk.last().say({ type: 'assistant', error: 'authentication_failed', message: { content: [] } })
    await flush()
    await w.advance(1)
    expect(published.at(-1)?.claudeSignInNeeded).toBe(true)
    w.sdk
      .last()
      .say({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-x', content: [] } } as never)
    await flush()
    await w.advance(1)
    expect(published.at(-1)).not.toHaveProperty('claudeSignInNeeded')
  } finally {
    w.host.halt()
    await w.host.idle()
  }
})
