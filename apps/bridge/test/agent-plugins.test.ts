import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { ExecResult } from '../src/exec.ts'
import { AgentPlugins, installEnv, type PluginDeps } from '../src/plugins/agent-plugins.ts'
import { PLUGIN_WORDS as W } from '../src/plugins/plugin-words.ts'
import { enabledPluginKeys, readInstalledPlugins } from '../src/supervisor/worker-mcp.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(60_000))

let h: Harness | undefined
const dirs: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const put = (path: string, v: unknown) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v))
}
const entry = [{ hooks: [{ type: 'command', command: 'true' }] }]

type Calls = Array<{ argv: string[]; env: Record<string, string> }>
async function start(over: Partial<PluginDeps> = {}, threads: unknown[] = []) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      dedicated: { enabled: true },
      threads: [...c.threads, ...threads],
    })) as never,
  })
  const claudeDir = mkdtempSync(join(tmpdir(), 'cd'))
  dirs.push(claudeDir)
  addMarketplace(claudeDir, 'market')
  const calls: Calls = []
  const deps: PluginDeps = {
    claudeDir: async () => ({ dir: claudeDir, set: true }),
    claudeBin: () => '/usr/bin/claude',
    run: async (argv, env) => {
      calls.push({ argv, env })
      // a real install writes these two files: do the same for `install`
      if (argv[1] === 'plugin' && argv[2] === 'install') installed(claudeDir, argv[3] as string)
      return { ok: true, stdout: '', code: 0 }
    },
    ...over,
  }
  const svc = new AgentPlugins(h.bridge.ctx, deps)
  h.bridge.ctx.agentPlugins = svc
  return { x: h, svc, claudeDir, calls }
}

/** What `claude plugin install` leaves: installed_plugins.json and the user-scope enabledPlugins. */
function installed(claudeDir: string, key: string, hooks?: unknown) {
  const name = key.split('@')[0] as string
  const root = join(claudeDir, 'plugins', 'cache', key.split('@')[1] as string, name, '1.0.0')
  put(join(claudeDir, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { [key]: [{ scope: 'user', installPath: root, version: '1.0.0' }] },
  })
  put(join(claudeDir, 'settings.json'), { enabledPlugins: { [key]: true } })
  if (hooks) put(join(root, 'hooks', 'hooks.json'), hooks)
  put(join(root, '.mcp.json'), { mcpServers: { [`${name}-srv`]: { command: 'true' } } })
}

/** A marketplace that has been added (`claude plugin marketplace add`): in known_marketplaces.json, with a marketplace.json of its plugins. */
function addMarketplace(claudeDir: string, market: string, source: unknown = { source: 'github', repo: 'a/b' }) {
  const loc = join(claudeDir, 'plugins', 'marketplaces', market)
  put(join(claudeDir, 'plugins', 'known_marketplaces.json'), { [market]: { source, installLocation: loc } })
  put(join(loc, '.claude-plugin', 'marketplace.json'), { plugins: [] })
}

/** A marketplace that is already on this computer (so its plugins' hooks can be read before the install). */
function marketplace(
  claudeDir: string,
  market: string,
  plugin: string,
  hooks: unknown,
  source: unknown = { source: 'github', repo: 'a/b' },
) {
  const loc = join(claudeDir, 'plugins', 'marketplaces', market)
  put(join(claudeDir, 'plugins', 'known_marketplaces.json'), { [market]: { source, installLocation: loc } })
  put(join(loc, '.claude-plugin', 'marketplace.json'), { plugins: [{ name: plugin, source: `./plugins/${plugin}` }] })
  if (hooks) put(join(loc, 'plugins', plugin, 'hooks', 'hooks.json'), hooks)
}

const cards = (x: Harness): CardT[] =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create')
    .map((f) => (f.frame as { card: CardT }).card)
    .filter((c) => (c.payload as { plugin_add?: unknown })?.plugin_add !== undefined)
const updates = (x: Harness, id: string) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id)
    .map((f) => f.frame as { state: string; result?: { ok: boolean; text: string } })

describe('the request', () => {
  test('shell words and paths are refused before anything is made', async () => {
    const { x, svc, calls } = await start()
    expect((await svc.request('../x', 'market')).ok).toBe(false)
    expect((await svc.request('a;rm', 'market')).ok).toBe(false)
    expect(cards(x)).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })
})

describe('the owner’s tap', () => {
  test('Cancel (kill) runs nothing', async () => {
    const { x, svc, calls } = await start()
    await svc.request('notes', 'market')
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    await x.app.resolveCard(c, 'kill', c.payload_hash)
    await eventually(() => expect(x.bridge.ctx.ledger.get(c.id)?.state).not.toBe('pending'))
    await sleep(50) // timing-ok: negative window
    expect(calls).toHaveLength(0)
  })
})

describe('the signed plugin.add.request frame', () => {
  const results = (x: Harness) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'plugin.add.result')
      .map((f) => f.frame as { id: string; control_id: string; ok: boolean; text: string; card_id?: string })

  test('a signed request gets one card and a result naming it; a replay of the same control_id gets the stored result, not a second card', async () => {
    const { x, claudeDir } = await start()
    marketplace(claudeDir, 'market', 'notes', { hooks: { Stop: entry } })
    const f = await x.app.sendPluginAddRequest('notes', 'market')
    await eventually(() => expect(results(x)).toHaveLength(1))
    const r = results(x)[0]
    expect(r).toMatchObject({ control_id: f.control_id, ok: true })
    expect(cards(x)).toHaveLength(1)
    expect(r?.card_id).toBe((cards(x)[0] as CardT).id)
    await x.app.sendPluginAddRequest('notes', 'market', { control_id: f.control_id })
    // the replayed result keeps the control id and outcome but is a new frame: the first id was already acked
    await eventually(() => expect(results(x)).toHaveLength(2))
    expect(results(x)[1]).toMatchObject({ control_id: f.control_id, ok: true })
    expect(results(x)[1]?.id).not.toBe(r?.id)
    expect(cards(x)).toHaveLength(1)
  })
})

describe('the request target', () => {
  const results = (x: Harness) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'plugin.add.result')
      .map((f) => f.frame as { control_id: string; ok: boolean; text: string; card_id?: string })

  test('a request for a thread that is not there is never turned into an install for Main: refused in words, no card, nothing run', async () => {
    const { x, claudeDir, calls } = await start()
    marketplace(claudeDir, 'market', 'notes', { hooks: { Stop: entry } })
    await x.app.sendPluginAddRequest('notes', 'market', { target: { thread: 'trip' } })
    await eventually(() => expect(results(x)).toHaveLength(1))
    expect(results(x)[0]).toMatchObject({ ok: false })
    expect(cards(x)).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })
})

describe('one thread only', () => {
  const trip = {
    id: 'trip',
    name: 'Trip planning',
    kind: 'agent',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
  }
  const work = { ...trip, id: 'work', name: 'Work' }
  const listOf = (x: Harness, id: string) =>
    (x.bridge.ctx.config.config.threads.find((y) => y.id === id) as { plugins?: string[] } | undefined)?.plugins
  /** A fake `claude` that does what 2.1.332 did: install writes the files and switches the plugin on; disable switches it off. */
  const fake =
    (claudeDir: string, calls: Calls, over: { disableWorks?: boolean } = {}) =>
    async (argv: string[], env: Record<string, string>): Promise<ExecResult> => {
      calls.push({ argv, env })
      const key = argv[3] as string
      if (argv[2] === 'install') installed(claudeDir, key)
      if (argv[2] === 'disable' && over.disableWorks !== false)
        put(join(claudeDir, 'settings.json'), { enabledPlugins: { [key]: false } })
      return { ok: true, stdout: '', code: 0 }
    }
  const onKeys = (claudeDir: string) => enabledPluginKeys(claudeDir)
  async function ask(over: Parameters<typeof fake>[2] = {}, threads: unknown[] = [trip, work]) {
    const calls: Calls = []
    // the service reads these at each call, so a test can change them after it has started
    const deps = { run: undefined as unknown as PluginDeps['run'] }
    const s = await start({ run: (argv, env, ms) => deps.run(argv, env, ms) }, threads)
    deps.run = fake(s.claudeDir, calls, over)
    marketplace(s.claudeDir, 'market', 'notes', { hooks: { Stop: entry } })
    return { ...s, calls, deps }
  }

  test('the tap installs, switches it off at user scope, and adds it to that thread’s list: Main and the other thread are unchanged', async () => {
    const { x, svc, claudeDir } = await ask()
    const mainBefore = onKeys(claudeDir)
    await svc.request('notes', 'market', { thread: 'trip' })
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    await x.app.resolveCard(c, 'primary', c.payload_hash)
    await eventually(() => expect(updates(x, c.id).some((u) => u.state === 'done')).toBe(true))
    // its files are in Main's folder, and Main's user scope is as it was
    expect(readInstalledPlugins(claudeDir)?.map((p) => p.key)).toEqual(['notes@market'])
    expect(onKeys(claudeDir)).toEqual(mainBefore)
    expect(listOf(x, 'trip')).toEqual(['notes@market'])
    expect(listOf(x, 'work')).toBeUndefined()
  })

  test('a disable that did not take: it says so, and the plugin is NOT put on the thread’s list (it is on for everyone, which is not what was asked)', async () => {
    const { x, svc } = await ask({ disableWorks: false })
    await svc.request('notes', 'market', { thread: 'trip' })
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    await x.app.resolveCard(c, 'primary', c.payload_hash)
    await eventually(() => expect(updates(x, c.id).some((u) => u.state === 'failed')).toBe(true))
    expect(listOf(x, 'trip')).toBeUndefined()
  })

  test('the plugin’s servers are offered to that thread’s MCP list only, not to another thread that has one', async () => {
    const withList = (base: typeof trip, mcp: string[]) => ({ ...base, session_opts: { mcp_allow: mcp } })
    const { x, svc } = await ask({}, [withList(trip, ['github']), withList(work, ['github'])])
    const proposals: Array<Record<string, unknown>> = []
    x.bridge.ctx.configProposals = {
      propose: async (a: Record<string, unknown>) => {
        proposals.push(a)
        return { ok: true, text: 'ok' }
      },
    } as never
    await svc.request('notes', 'market', { thread: 'trip' })
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    await x.app.resolveCard(c, 'primary', c.payload_hash)
    await eventually(() => expect(updates(x, c.id).some((u) => u.state === 'done')).toBe(true))
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({
      thread_id: 'trip',
      changes: [{ path: 'threads.trip.mcp_allow', value: ['github', 'plugin:notes:notes-srv'] }],
    })
  })

  test('a channel plugin cannot be installed for a thread', async () => {
    const { x, svc, calls } = await ask()
    expect((await svc.request('telegram', 'market', { thread: 'trip' })).ok).toBe(false)
    expect(cards(x)).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })
})

describe('Main’s folder, not the bridge’s', () => {
  test('the install sees a short allowlist of the environment: its programs, proxies, the ssh agent and the temp folder; no token or key', () => {
    const env = installEnv(
      { PATH: '/bin', HOME: '/h', SSH_AUTH_SOCK: '/s', GITHUB_TOKEN: 'private', GIT_ASKPASS: '/leak' },
      { dir: '/h/.claude', set: false },
    )
    expect(env.SSH_AUTH_SOCK).toBe('/s')
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.GIT_ASKPASS).toBeUndefined()
  })
})

describe('what Claude Code did on a real 2.1.332', () => {
  const tapAndWait = async (x: Harness, c: CardT, state = 'done') => {
    await x.app.resolveCard(c, 'primary', c.payload_hash)
    await eventually(() => expect(updates(x, c.id).some((u) => u.state === state)).toBe(true))
    return updates(x, c.id).find((u) => u.state === state)?.result?.text ?? ''
  }
  const ask = async (svc: AgentPlugins, x: Harness, plugin: string) => {
    await svc.request(plugin, 'market')
    await eventually(() =>
      expect(
        cards(x).some((c) => (c.payload as { plugin_add?: { plugin?: string } }).plugin_add?.plugin === plugin),
      ).toBe(true),
    )
    return cards(x).find(
      (c) => (c.payload as { plugin_add?: { plugin?: string } }).plugin_add?.plugin === plugin,
    ) as CardT
  }

  describe('a plugin that runs a command when it installs: -y, shown on the card; for nothing else', () => {
    const entryOf = (claudeDir: string, entry: Record<string, unknown>) =>
      put(join(claudeDir, 'plugins', 'marketplaces', 'market', '.claude-plugin', 'marketplace.json'), {
        plugins: [entry],
      })
    const helpRun = (claudeDir: string, calls: Calls) => async (argv: string[], env: Record<string, string>) => {
      calls.push({ argv, env })
      if (argv[2] === 'install') installed(claudeDir, argv[3] as string)
      return { ok: true as const, stdout: '', code: 0 as const }
    }
    const installArgv = (calls: Calls) => calls.find((k) => k.argv[2] === 'install')?.argv

    test('a command-SOURCE entry: the card says what it runs and shows the exact argv with -y; the tap runs that argv', async () => {
      const calls: Calls = []
      const { x, svc, claudeDir } = await start()
      entryOf(claudeDir, { name: 'cmd', source: { source: 'command', command: 'make plugin' } })
      ;(svc as unknown as { deps: PluginDeps }).deps.run = helpRun(claudeDir, calls)
      const c = await ask(svc, x, 'cmd')
      expect(c.body).toContain('make plugin')
      expect(c.body).toContain('/usr/bin/claude plugin install cmd@market --scope user -y')
      await tapAndWait(x, c)
      expect(installArgv(calls)).toEqual([
        '/usr/bin/claude',
        'plugin',
        'install',
        'cmd@market',
        '--scope',
        'user',
        '-y',
      ])
    })
  })

  test('every malformed hooks file shows the approve warning on the CARD too (a hooks that is not a table; an event that is not a list)', async () => {
    const forms: Record<string, unknown> = {
      'hk-str': { hooks: 'x' },
      'hk-arr': { hooks: [] },
      'hk-odd': { hooks: { PreToolUse: {} } },
    }
    const { x, svc, claudeDir } = await start()
    put(join(claudeDir, 'plugins', 'marketplaces', 'market', '.claude-plugin', 'marketplace.json'), {
      plugins: Object.keys(forms).map((name) => ({ name, source: `./plugins/${name}` })),
    })
    for (const [name, body] of Object.entries(forms)) {
      put(join(claudeDir, 'plugins', 'marketplaces', 'market', 'plugins', name, 'hooks', 'hooks.json'), body)
      const c = await ask(svc, x, name)
      expect(c.body, name).toContain(W.hooksMalformed)
      expect(c.warning, name).toBe(W.approves)
    }
  })
})
