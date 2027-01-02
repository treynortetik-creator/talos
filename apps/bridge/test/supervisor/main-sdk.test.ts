import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { resolveConfigChanges } from '@talos-app/protocol'
import { fakeSdkQuery, loadExampleConfig } from '@talos-app/testkit'
import { realClock } from '../../src/clock.ts'
import { companyRuleSentence, type ManagedRules } from '../../src/company-rules.ts'
import type { BridgeContext } from '../../src/context.ts'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { openHistory } from '../../src/history-store.ts'
import { claimFirst, claimMainInbound, mainEmitter, markLanded, queueMainInbound } from '../../src/main-inbound.ts'
import { MAIN_POINTER, raiseMainWake } from '../../src/main-wake.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { askMainCommand } from '../../src/session/sdk-main-command.ts'
import { applyControl, saveMainFlag } from '../../src/supervisor/cli.ts'
import { stopMarkerKind } from '../../src/supervisor/control-file.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { lastFlagValue } from '../../src/supervisor/worker-policy.ts'
import { sdkSpawn } from '../sdk-thread/sdk-spawn.ts'
import { macOf } from './config-dir-world.ts'
import { seedHistory } from './empty-history.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

afterEach(cleanFakeMainHosts)
// These are the Linux rules (main.runtime in supervisor.json); the Mac's are in main-mac.test.ts. The tests also run on a Mac.
const hostWas = superviseHost.platform
beforeEach(() => {
  superviseHost.platform = 'linux'
})
afterEach(() => {
  superviseHost.platform = hostWas
})

const [roots, hosts] = [[] as string[], [] as { stop: (o: { quiet: boolean }) => unknown }[]]
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop({ quiet: true })
})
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
  seedHistory(home)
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
    audit: () => {},
    publish: () => {},
  }
  const host = new MainSdkHost(deps, home, sdk.queryFn)
  hosts.push(host)
  return {
    host,
    deps,
    pane,
    sdk,
    sdkOpts,
    cfg,
    home,
    id,
    save,
    advanceTo: (s: number) => {
      now = s
    },
    advance: async (s: number) => {
      now += s
      await host.tick()
    },
  }
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

it('reads the owner runtime and refuses agent changes', () => {
  const w = world()
  expect(readSupervisorConfig(w.home, w.home)).toMatchObject({ runtime: 'sdk' })
  expect(resolveConfigChanges([{ path: 'main.runtime', value: 'sdk' }], loadExampleConfig('default'))).toMatchObject({
    ok: false,
  })
  w.cfg.main.runtime = 'bad'
  w.save()
  expect(readSupervisorConfig(w.home, w.home)).toHaveProperty('error')
})

it('Main leaves its terminal once its box is empty and its jobs are over; only a draft or a turn holds its messages', async () => {
  const w = world()
  Object.assign(w.cfg, { main: { runtime: 'cli' }, args: [] })
  w.save()
  const rule = '─'.repeat(40)
  let [box, job, at] = ['❯ half a thought', true, 100]
  Object.assign(w.pane, { visibleRowsEscaped: async () => ['Welcome back', rule, box, rule, '  ? for shortcuts'] })
  const proc = (pid: number | null, ppid: number | null, name: string) => ({ pid: pid ?? 0, ppid: ppid ?? 0, name })
  w.deps.procTable = () => [proc(w.pane.pid, 1, 'claude'), proc(7, job ? w.pane.pid : 1, 'bash')]
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  const store = openHistory(join(w.home, 'history.sqlite'))
  const ctx = { mode: 'live', env: {}, store, paths: { home: w.home }, clock: realClock } as unknown as BridgeContext
  const looks = async (times: number) => {
    for (let i = 0; i < times; i++, at += 31, w.advanceTo(at)) await main.tick().then(flush)
    return [main.status().phase, await mainEmitter(ctx, async () => {})({ content: 'hi', meta: {} } as never)]
  }
  await main.attachOrStart(true)
  expect(await looks(4)).toEqual(['running', true])
  w.cfg.main.runtime = 'sdk'
  w.save()
  expect(await looks(4)).toEqual(['running', false]) // a draft
  box = '❯ \x1b[7mT\x1b[0m\x1b[2mry "fix the door"\x1b[0m'
  for (let i = 0; i < 4; i++) expect(await looks(1)).toEqual(['running', true]) // a job
  job = false
  expect(await looks(1)).toEqual(['running', false]) // held again, then the switch
  for (let i = 0; i < 20 && !w.sdk.children.length; i++) await looks(1)
  expect(w.sdk.children).not.toHaveLength(0)
})

// Main's pane had the owner's user-scope servers and claude.ai connectors; the SDK child skips both under --strict-mcp-config.
const mcpScopeWorld = (opts: { claudeJson?: string; approved?: string[]; projectServers?: string[] } = {}) => {
  const w = world()
  if (opts.claudeJson !== undefined || opts.approved)
    writeFileSync(
      join(w.home, '.claude.json'),
      opts.claudeJson ??
        JSON.stringify({
          mcpServers: {
            'talos-browser': { command: '/nohome/alex/bin/browser-mcp' },
            blender: { command: '/nohome/alex/bin/blender-mcp' },
          },
          projects: { [w.home]: { enabledMcpjsonServers: opts.approved ?? [] } },
        }),
    )
  writeFileSync(
    join(w.home, '.mcp.json'),
    JSON.stringify({
      mcpServers: Object.fromEntries(
        (opts.projectServers ?? ['approved', 'stranger']).map((n) => [n, { command: `/nohome/alex/${n}` }]),
      ),
    }),
  )
  return w
}
const disabledOf = (o: Options): string[] => {
  const s = typeof o.settings === 'string' ? (JSON.parse(o.settings) as { disabledMcpjsonServers?: string[] }) : {}
  return s.disabledMcpjsonServers ?? []
}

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
})

it('Main takes approvals from the config in CLAUDE_CONFIG_DIR, not from ~/.claude.json', async () => {
  const w = mcpScopeWorld({ approved: ['stranger'] }) // ~/.claude.json approves "stranger" only
  const dir = join(w.home, 'cfg')
  mkdirSync(dir)
  writeJsonAtomic(join(dir, '.claude.json'), { projects: { [w.home]: { enabledMcpjsonServers: ['approved'] } } })
  ;(w.cfg as Record<string, unknown>).env = { CLAUDE_CONFIG_DIR: dir }
  w.save()
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(false)
  expect(disabledOf(o)).toEqual(['stranger'])
})

it('Main always switches off a project talos-app, approved or not: the SDK’s in-process server must win', async () => {
  const w = mcpScopeWorld({ approved: ['approved', 'talos-app'], projectServers: ['talos-app', 'approved'] })
  await w.host.attachOrStart(true)
  const o = w.sdk.last().options as Options
  expect(o.strictMcpConfig).toBe(false)
  expect(disabledOf(o)).toEqual(['talos-app'])
  expect(o.mcpServers?.['talos-app']).toBeDefined()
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
  await w.host.tick().then(flush)
  expect(child.inputs).toHaveLength(1)
  expect(JSON.stringify(child.inputs)).toContain(MAIN_POINTER)
  raiseMainWake(w.home)
  raiseMainWake(w.home)
  await w.host.tick().then(flush)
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
})

it('refuses Main before querying when its selected managed settings configure a custom endpoint', async () => {
  const w = world()
  writeFileSync(join(w.home, 'selected.json'), '{"env":{"ANTHROPIC_BASE_URL":"https://example.com"}}')
  w.cfg.args.push('--managed-settings=selected.json')
  w.save()

  await w.host.start()
  expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
  expect(w.sdk.children).toHaveLength(0)
})

it('a company rule that turns off the protection hooks holds Main until the restriction is lifted', async () => {
  const w = world()
  let managed: ManagedRules['managed'] = { allowManagedHooksOnly: true }
  w.deps.companyRule = async (o) => companyRuleSentence({ managed, allowed: [], onlyServers: null }, o.how)
  await w.host.start()
  await w.advance(61)
  expect(w.sdk.children).toHaveLength(0)
  expect(w.host.status().phase).toBe('starting') // 'stopped' would make the Mac app start the pane, under the same rule
  managed = {}
  await w.advance(61)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.host.status().phase).toBe('running')
})

it('a start goes on with a cut turn, wakes Main once for what waits, and not for what a finished or stopped turn had read', async () => {
  const w = world()
  const { db } = openHistory(join(w.home, 'history.sqlite'))
  const say = (kind: string, trust: string) => queueMainInbound(db, w.home, { content: kind, meta: { trust, kind } })
  const read = () => {
    const ids = claimMainInbound(db, undefined, 'main').messages.map((m) => Number(m.delivery_id))
    markLanded({ store: { db }, clock: { now: w.deps.wallMs } } as BridgeContext, ids)
  }
  const restart = async (finish = false) => {
    w.host.halt()
    if (w.sdk.children.length) expect(w.sdk.last().closed).toBe(false)
    if (finish) w.sdk.last().finishTurn()
    else w.host['drained']?.() // the 3 s it gives a running turn are over
    await w.host.idle()
    w.host = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
    await w.host.start()
    w.host.bridge.readFirst = async (uuid) => JSON.stringify(claimFirst(db, uuid, 'next') ?? '')
    for (let i = 0; i < 3; i++) await w.host.tick().then(flush)
    return w.sdk.last().inputs.map((m) => JSON.stringify(m).includes('Continue where you left off.'))
  }
  const task = (subtype: string, more: object) =>
    w.sdk.last().say({ type: 'system', subtype, task_id: 'h1', session_id: w.id, ...more } as never)
  say('schedule_run', 'system')
  expect(await restart()).toEqual([false])
  read()
  await endTurn(w, { subtype: 'error_during_execution', is_error: true })
  w.advanceTo(200)
  w.sdk.last().assistant('Compacted.')
  await endTurn(w)
  expect(await restart()).toEqual([false]) // the turn that read it failed; the good one after it had not read it
  w.advanceTo(300)
  read()
  task('task_started', { task_type: 'local_agent', is_backgrounded: true })
  task('task_notification', { status: 'completed', summary: 'Done' })
  await endTurn(w)
  expect(await restart()).toEqual([false]) // a helper's result may still have been on its way
  w.advanceTo(400)
  read()
  expect(await restart(true)).toEqual([]) // read, and its turn ended by itself while Talos stopped
  expect(w.sdk.last().options.resume).toBe(w.id)
  say('card_action', 'owner')
  await w.host.tick().then(flush)
  read()
  await endTurn(w)
  expect(await restart()).toEqual([])
  expect(db.query('SELECT 1 FROM main_inbound WHERE batch_id IS NULL').all()).toEqual([]) // it can still be confirmed
  say('wake', 'system')
  await w.host.tick().then(flush)
  read()
  say('text', 'owner')
  expect(await restart()).toEqual([true]) // the turn was cut: its one line says to read the new message too
  read()
  say('later', 'owner')
  await w.host.stop({ byOwner: true }) // what the stopped turn had read is done for good, what came later is not
  expect(claimMainInbound(db, undefined, 'main').messages.map((m) => m.content)).toEqual(['later'])
  db.close()
})

/** A Main that runs with every permission, and the app's request to change that while it is live. */
function bypassWorld() {
  const w = world()
  w.cfg.args = ['--dangerously-skip-permissions']
  w.cfg.session.conversation_seen = true
  w.save()
  writeJsonAtomic(join(w.home, 'config.json'), loadExampleConfig('default'))
  const request = (mode: string) => {
    const ts = w.deps.wallMs()
    writeJsonAtomic(join(w.home, 'sdk-host-requests/.main-permission'), {
      v: 1,
      action: 'set_permission_mode',
      ts,
      mode,
    })
  }
  return { w, request }
}

it('keeps a narrower live permission mode across a relaunch and a model change, and a new conversation starts without it', async () => {
  const { w, request } = bypassWorld()
  await w.host.start()
  expect(w.sdk.last().options.permissionMode).toBe('bypassPermissions')
  request('ask')
  await w.host.tick().then(flush)
  expect(w.sdk.last().permissionModes).toEqual(['default'])
  await w.host.stop()
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  await main.attachOrStart(true)
  expect(w.sdk.last().options.permissionMode).toBe('default')
  w.cfg.args.push('--model=opus')
  w.save()
  await main.tick()
  expect(w.sdk.last().options).toMatchObject({ resume: w.id, model: 'opus', permissionMode: 'default' })
  await main.stop()
  w.cfg.session.id = '22222222-2222-3333-4444-555555555555'
  w.save()
  await main.start()
  expect(w.sdk.last().options.permissionMode).toBe('bypassPermissions')
  await main.stop()
})

for (const narrowing of [true, false]) {
  it(`handles a pending live ${narrowing ? 'narrowing' : 'widening'} before the replacement child starts`, async () => {
    const { w, request } = bypassWorld()
    await w.host.start()
    const child = w.sdk.last()
    if (!narrowing) {
      request('ask')
      await w.host.tick().then(flush)
      expect(child.permissionModes).toEqual(['default'])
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
    } finally {
      pending.resolve()
      await w.host.stop()
    }
  })
}

const SIGNED_IN = {
  apiProvider: 'firstParty',
  subscriptionType: 'Claude Max',
  apiKeySource: 'none',
  tokenSource: 'claude.ai',
}

it('SDK Main never retries a refused sign-in on its own across long waits', async () => {
  const w = world(false)
  await w.host.start()
  expect([w.host.status().phase, w.host.signedOut()]).toEqual(['stopped', false]) // no account report
  w.sdkOpts.account = SIGNED_IN
  for (let i = 1; i <= 5; i++) {
    w.advanceTo(100 + i * 86_400)
    await w.host.tick().then(flush)
  }
  expect(w.sdk.children).toHaveLength(1)
  expect(w.host.status().phase).toBe('stopped')
})

it('reaps the previous supervisor’s recorded child before checking the channels', async () => {
  const w = world()
  const child = { pid: 4321, start: 'previous' }
  writeJsonAtomic(join(w.home, 'launch/main-sdk-child.json'), child)
  const order: unknown[] = []
  let gone = false
  const replacement = new MainSdkHost(w.deps, w.home, w.sdk.queryFn, async (pid, token) => {
    order.push({ pid, start: token })
    return gone ? 'gone' : 'alive'
  })
  w.deps.takeover = async () => {
    order.push('takeover')
    return []
  }
  hosts.push(replacement)
  await replacement.start()
  expect(order).toEqual([child])
  expect(replacement.status().phase).toBe('blocked')
  gone = true
  await w.advance(60)
  await replacement.tick()
  expect(order).toEqual([child, child, 'takeover'])
  expect(replacement.status().phase).toBe('running')
})

it('owner Stop interrupts SDK initialization', async () => {
  const w = world()
  const phases: string[] = []
  w.deps.publish = (status) => void phases.push(status.phase)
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
  expect(main.status().phase).toBe('stopped')
  release.resolve()
  await Promise.all([start, stop])
  expect(main.status().phase).toBe('stopped')
  expect(phases).not.toContain('running')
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

// /model x and /effort x on Main: the live session and the saved value (supervisor.json `main_flags`, never `args`) change together
type Saved = { args?: string[]; main_flags?: { model?: string; effort?: string } }
const fileOf = (w: ReturnType<typeof world>) =>
  JSON.parse(readFileSync(join(w.home, 'supervisor.json'), 'utf8')) as Saved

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
})

// MCP sign-in through the real host path: the request goes through a file no session can read, the host's tick() takes it, and the
// answer carries the page address and status. The host lists servers needing sign-in by name and host, with no address.
const SIGNIN_PAGE = `https://auth.example.com/authorize?client_id=x&redirect_uri=${encodeURIComponent('http://localhost:3118/callback')}&state=st4te`

it('a paste that is not the redirect of the started sign-in never reaches the SDK (R1-6 at the host)', async () => {
  const w = world(true, { mcp: [{ name: 'docs', status: 'needs-auth' }], signIn: { authUrl: SIGNIN_PAGE } })
  await w.host.attachOrStart(true)
  const child = w.sdk.last()
  await mainCommand(w, '/mcp signin docs')
  const wrong = await mainCommand(w, '/mcp signin-done docs http://localhost:9999/callback?code=c0de&state=st4te')
  expect(wrong.ok).toBe(false)
  expect(child.signInCalls).toEqual(['authenticate:docs'])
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
  await w.advance(1).then(flush)
  await w.advance(1)
  expect(child.mcpSets).toHaveLength(1)
  expect(Object.keys(child.mcpSets[0] ?? {}).sort()).toEqual(['example-notes', 'talos-app'])
  expect(child.mcpSets[0]?.['example-notes']).toMatchObject({ headers: { Authorization: `Bearer ${SECRET}` } })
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
  await flush().then(flush)
}

it('a turn that read an owner message and ended without answering is given one more pass, then one row (#2058)', async () => {
  const w = world()
  await w.host.start()
  armMain(w, 'm_one')
  await endTurn(w)
  expect(debtState(w, 'm_one')).toBe('nudged')
  expect(w.sdk.last().inputs.length).toBeGreaterThan(0)
  const typed = w.sdk.last().inputs.length
  await endTurn(w) // the extra pass also ended without an answer
  expect(debtState(w, 'm_one')).toBe('due')
  expect(w.sdk.last().inputs.length).toBe(typed) // never a second nudge
})

it('fewer requests: the message opens the turn unless Claude can’t answer since before the start, the reply marked last ends it only when nothing waits or hangs on its end, and off changes nothing', async () => {
  for (const [on, wait] of [[false], [true, 'limit'], [true, 'sign-in'], [true]] as const) {
    const w = world()
    if (wait === 'limit') writeFileSync(join(w.home, 'main-limit-reset.json'), '{"reset":"2999-01-01T00:00:00Z"}')
    w.deps.signInNeed = { status: () => ({ claudeSignInNeeded: wait === 'sign-in' }), look() {}, message() {} } as never
    if (!on) writeFileSync(join(w.home, 'bridge.env'), 'TALOS_APP_MAIN_FEWER_REQUESTS=off\n')
    const told: string[] = []
    w.deps.tell = (e) => void told.push(e.kind)
    const history = openHistory(join(w.home, 'history.sqlite'))
    const say = (id: string) => {
      const meta = { trust: 'owner', message_id: id, kind: 'text', thread_id: 'general' }
      queueMainInbound(history.db, w.home, { content: `words of ${id}`, meta }, w.deps.wallMs())
    }
    w.host.bridge.readFirst = async (uuid) => JSON.stringify(claimFirst(history.db, uuid, 'main') ?? '')
    try {
      say('m_one') // it waits when Main starts
      await w.host.start()
      await w.host.tick().then(flush)
      const child = w.sdk.last()
      expect(JSON.stringify(child.inputs)).toContain(on && !wait ? 'words of m_one' : MAIN_POINTER)
      const hook = (child.options as Options).hooks?.PostToolBatch?.[0]?.hooks[0]
      expect(hook !== undefined).toBe(on)
      if (!hook || wait) continue
      child.say({ type: 'system', subtype: 'init', session_id: w.id, claude_code_version: '2.1.355' })
      await flush()
      const ask = (h: typeof hook, input: object) => h(input as never, undefined, {} as never)
      const step = async (tool_input: object, tool_response = 'sent (id: m_x)', more: string[] = []) => {
        const reply = { tool_name: 'mcp__talos-app__reply', tool_input, tool_response }
        const tool_calls = [reply, ...more.map((tool_name) => ({ ...reply, tool_name }))]
        await flush()
        return ask(hook, { hook_event_name: 'PostToolBatch', tool_calls, transcript_path })
      }
      const [last, transcript_path] = [{ last: true }, join(w.home, 'talk.jsonl')]
      const goal = (met: boolean) =>
        writeFileSync(transcript_path, JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met } }))
      const writes = (text: string) =>
        child.say({ type: 'assistant', message: { content: [{ type: 'text', text }], id: text } })
      const confirm = () => claimMainInbound(history.db, claimMainInbound(history.db).batch_id)
      const endsItself = async (id: string, session_crons: object[] = [], subtype = 'status') => {
        for (const g of (child.options as Options).hooks?.Stop ?? [])
          for (const h of g.hooks) await ask(h, { hook_event_name: 'Stop', session_crons })
        child.say({ type: 'system', subtype })
        await endTurn(w, { terminal_reason: 'completed' })
        say(id)
        await w.host.tick()
        if (id !== 'm_next') confirm()
      }
      confirm()
      goal(true)
      expect(await step(last)).toEqual({}) // a goal from before the start may still be open
      await endsItself('m_job', [{ id: 'job' }])
      expect(await step(last)).toEqual({}) // a repeating job, which only the turn's own end reports
      await endsItself('m_next')
      expect(await step(last)).toEqual({}) // its message is not confirmed yet
      confirm()
      expect(await step({ last: false })).toEqual({})
      expect(await step(last, 'sent (id: m_x)\nvoice_text made no audio')).toEqual({})
      expect(await step(last, undefined, ['Bash'])).toEqual({})
      w.host['last'].doubt('/goal the trip is booked')
      await endsItself('m_failed', [], 'notification')
      expect(await step(last)).toEqual({}) // the goal's check failed
      goal(false)
      await endsItself('m_goal')
      expect(await step(last)).toEqual({}) // nothing was said, but the goal is not known to be over
      goal(true)
      writes('Now I will save a note.')
      expect(await step(last)).toEqual({}) // more was announced beside the reply
      writes('')
      expect(await step(last)).toMatchObject({ continue: false })
      say('m_two') // after the turn was ended: it waits for the result and is not put into the turn
      await w.host.tick()
      expect(child.inputs).toHaveLength(5)
      await endTurn(w, { subtype: 'error_during_execution', is_error: true, terminal_reason: 'hook_stopped' })
      expect(child.inputs).toHaveLength(6)
      expect(told).toEqual([]) // no "stopped" line for an end of our own
    } finally {
      history.close()
      await w.host.stop()
    }
  }
})

it('a chat command cannot change the signed-in account', async () => {
  const w = world(true, { commands: [{ name: 'logout' }, { name: 'login' }] })
  await w.host.attachOrStart(true)
  for (const command of ['/Logout', '/login']) expect((await mainCommand(w, command)).ok).toBe(false)
  expect(w.sdk.last().inputs).toEqual([])
})

it('Main’s start flag turns Remote Control on at each start, until the owner types off', async () => {
  const [w, calls] = [world(), [] as unknown[][]]
  const enableRemoteControl = async (...args: unknown[]) => void calls.push(args)
  Object.assign(w.host, { queryFn: (p: never) => Object.assign(w.sdk.queryFn(p), { enableRemoteControl }) })
  await w.host.attachOrStart(true)
  expect((await mainCommand(w, '/remote-control off')).ok).toBe(true)
  await w.host.stop({ quiet: true })
  await w.host.start()
  await w.host.stop()
  expect(calls).toEqual([[true, expect.stringMatching(/^talos-main on ./)], [false]])
})

it('Main answers /context before its first message with the window its context file holds', async () => {
  const w = world(true)
  await w.host.attachOrStart(true)
  mkdirSync(join(w.home, 'run'), { recursive: true })
  writeFileSync(
    join(w.home, 'run/main-sdk-context.json'),
    JSON.stringify({ v: 1, session_id: w.id, tokens: 152_000, window: 400_000, at: 1 }),
  )
  Object.assign(w.sdk.last(), { getContextUsage: async () => ({ totalTokens: 152_000, maxTokens: 1_000_000 }) })
  expect((await mainCommand(w, '/context')).text).toContain('152k of 400k')
})

it('a billing key is refused without starting an account sign-in', async () => {
  const w = world({ ...SIGNED_IN, apiKeySource: 'ANTHROPIC_API_KEY' })
  await w.host.start()
  expect(w.host.signedOut()).toBe(false)
  expect(w.host.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
})

for (const mac of [false, true])
  it(`Main leaves a tool server out for an hour after a slow start, tells once, and brings it back on reconnect (settings as a file path${mac ? ', Mac' : ''})`, async () => {
    const bad = { name: 'bad', status: 'failed', config: { type: 'stdio', command: 'x' } }
    const w = world(true, { mcp: [{ name: 'talos-app', status: 'connected' }, bad] })
    mkdirSync(join(w.home, 'guards'))
    writeFileSync(join(w.home, 'guards/main-launch.json'), '{"feedbackSurveyRate":0}') // as guards installed leave it: a path, read by the terminal too
    w.cfg.args.push('--settings', 'guards/main-launch.json')
    w.save()
    if (mac)
      // as the Mac's prepare does (main-mac-host.ts): the settings are copied to run/ and the options point at that file
      w.deps.macSdk = {
        ...macOf({ HOME: '/nohome/alex' }),
        prepare: (o, dir, home) => {
          const given = String(o.settings)
          const file = join(home, 'run/main-sdk-settings.json')
          mkdirSync(join(home, 'run'), { recursive: true })
          writeFileSync(file, given.startsWith('{') ? given : readFileSync(join(dir, given), 'utf8'))
          return { options: { ...o, settings: file } }
        },
      }
    w.cfg.session.conversation_seen = true // every start resumes, as the CLI then waits for each server
    const told: string[] = []
    w.deps.tell = (e) => void (e.kind === 'sdk_line' && told.push(e.text))
    let slow = false
    let calls = 0
    w.host.initWait = { clock: { ...realClock, now: () => (calls++ === 0 || !slow ? 0 : 31_000) }, ms: 60_000 }
    const denied = () =>
      (mac
        ? readFileSync(join(w.home, 'run/main-sdk-settings.json'), 'utf8')
        : String(w.sdk.last().options.settings)
      ).split('"bad"').length - 1
    await w.host.start()
    expect([denied(), told]).toEqual([0, []]) // a fast start blames nothing
    slow = true
    await w.host.stop({ quiet: true })
    calls = 0
    await w.host.start()
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('"bad"')
    expect(readFileSync(join(w.home, 'main-mcp-skip.json'), 'utf8')).toContain('"bad"')
    await w.host.stop({ quiet: true })
    calls = 0
    await w.host.start()
    expect([denied(), told]).toEqual([1, told]) // left out now, and not told again
    expect((w.sdk.last().options.systemPrompt as { append: string }).append).toContain('"bad"')
    await mainCommand(w, '/mcp reconnect bad')
    await w.host.stop({ quiet: true })
    calls = 0
    await w.host.start()
    expect(denied()).toBe(0) // reconnecting brought it back
    expect(readFileSync(join(w.home, 'guards/main-launch.json'), 'utf8')).toBe('{"feedbackSurveyRate":0}') // never written
    await w.host.stop()
  })
