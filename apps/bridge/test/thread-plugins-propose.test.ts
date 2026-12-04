// A thread's own plugin list through the settings proposal, as the thread's icon goes: the thread's own session proposes `threads.<id>.plugins`, the
// owner's tap applies an addition (always a card from a thread session, whatever the lock or trust state); taking a plugin off may be direct, and the proposal's answer says which listed plugins are not
// installed yet. Another thread's list, and anything that is not a plugin key, is refused. Real bridge and ledger; a fake Main config folder.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { AgentPlugins } from '../src/plugins/agent-plugins.ts'
import { PLUGIN_WORDS } from '../src/plugins/plugin-words.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'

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
  writeFileSync(path, JSON.stringify(v))
}
const thread = (id: string) => ({
  id,
  name: id,
  kind: 'agent',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
})
let claudeDirOf = ''

async function start(o: { lock?: boolean } = {}) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      ...(o.lock ? { settings_lock: true } : {}),
      dedicated: { enabled: true },
      threads: [...c.threads, thread('trip'), thread('work'), { ...thread('plain'), session: undefined }],
    })) as never,
  })
  const claudeDir = mkdtempSync(join(tmpdir(), 'cd'))
  dirs.push(claudeDir)
  claudeDirOf = claudeDir
  // Main's config folder: notes@market is installed (and off), nothing else is
  put(join(claudeDir, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'notes@market': [{ scope: 'user', installPath: join(claudeDir, 'plugins', 'cache', 'market', 'notes', '1.0.0') }],
    },
  })
  put(join(claudeDir, 'settings.json'), {})
  h.bridge.ctx.agentPlugins = new AgentPlugins(h.bridge.ctx, {
    claudeDir: async () => ({ dir: claudeDir, set: true }),
    rooted: () => false,
    claudeBin: () => '/usr/bin/claude',
    run: async () => ({ ok: true, stdout: '', code: 0 }),
  })
  return h
}

const cards = (x: Harness): CardT[] =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create')
    .map((f) => (f.frame as { card: CardT }).card)
    .filter((c) => c.kind === 'config')
const plugins = (x: Harness, id: string) =>
  (x.bridge.ctx.config.config.threads.find((y) => y.id === id) as { plugins?: string[] })?.plugins
const propose = (x: Harness, scope: string, thread_id: string, changes: unknown) =>
  x.bridge.ctx.configProposals?.propose({ thread_id, reason: 'Trip needs the notes plugin.', changes }, { scope })

describe('the thread’s own session proposes its plugins', () => {
  test('with the settings lock on it is a card, marked high, and nothing is written until the owner taps; the tap writes the list', async () => {
    const x = await start({ lock: true })
    const r = await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: ['notes@market'] }])
    expect(r?.ok, r?.text).toBe(true)
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    expect(c.risk).toBe('high')
    expect(c.body).toContain('notes@market')
    expect(plugins(x, 'trip')).toBeUndefined()
    await x.app.resolveCard(c, 'primary', c.payload_hash)
    await eventually(() => expect(plugins(x, 'trip')).toEqual(['notes@market']))
    expect(plugins(x, 'work')).toBeUndefined() // no other thread
  })

  test('a thread session that ADDS a plugin always gets a card, with the lock off and the agent quiet: nothing is applied', async () => {
    const x = await start()
    const r = await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: ['notes@market'] }])
    expect(r?.ok, r?.text).toBe(true)
    expect(r?.text).toContain('card')
    await eventually(() => expect(cards(x)).toHaveLength(1))
    expect(plugins(x, 'trip')).toBeUndefined()
    const c = cards(x)[0] as CardT
    await x.app.resolveCard(c, 'primary', c.payload_hash)
    await eventually(() => expect(plugins(x, 'trip')).toEqual(['notes@market']))
  })

  test('taking a plugin OFF its own thread is made at once by the thread session (lock off, quiet)', async () => {
    const x = await start()
    const cur = x.bridge.ctx.config.config
    const withList = cur.threads.map((y) => (y.id === 'trip' ? { ...y, plugins: ['notes@market'] } : y))
    expect(x.bridge.ctx.config.applyPatch(cur.rev, { threads: withList }, Date.now(), { agent: true }).ok).toBe(true)
    const r = await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: [] }])
    expect(r?.ok, r?.text).toBe(true)
    expect(plugins(x, 'trip')).toBeUndefined()
    expect(cards(x)).toHaveLength(0)
  })

  test('Main proposing a thread’s plugins keeps the setup rule (made at once when quiet and unlocked, as for the MCP list)', async () => {
    const x = await start()
    const r = await x.bridge.ctx.configProposals?.propose({
      thread_id: 'trip',
      reason: 'The owner asked for it.',
      changes: [{ path: 'threads.trip.plugins', value: ['notes@market'] }],
    })
    expect(r?.ok, r?.text).toBe(true)
    expect(plugins(x, 'trip')).toEqual(['notes@market'])
  })

  describe('Main adds plugins to a thread’s list (lock off, quiet)', () => {
    const mainAdds = (x: Harness, value: string[]) =>
      x.bridge.ctx.configProposals?.propose({
        thread_id: 'trip',
        reason: 'The owner asked for it.',
        changes: [{ path: 'threads.trip.plugins', value }],
      })
    /** Installs a second plugin in Main's folder with these hooks (a string is written as it is). */
    const install = (key: string, hooks?: unknown) => {
      const [name, market] = key.split('@') as [string, string]
      const root = join(claudeDirOf, 'plugins', 'cache', market, name, '1.0.0')
      const file = join(claudeDirOf, 'plugins', 'installed_plugins.json')
      const cur = JSON.parse(readFileSync(file, 'utf8'))
      cur.plugins[key] = [{ scope: 'user', installPath: root }]
      writeFileSync(file, JSON.stringify(cur))
      if (hooks !== undefined) {
        mkdirSync(join(root, 'hooks'), { recursive: true })
        writeFileSync(join(root, 'hooks', 'hooks.json'), typeof hooks === 'string' ? hooks : JSON.stringify(hooks))
      }
    }
    const hooky = (event: string) => ({ hooks: { [event]: [{ hooks: [{ type: 'command', command: 'true' }] }] } })

    test('an ordinary plugin (hooks read, none can approve): applied directly, no card', async () => {
      const x = await start()
      install('plain@market', hooky('Stop'))
      const r = await mainAdds(x, ['plain@market'])
      expect(r?.ok, r?.text).toBe(true)
      expect(plugins(x, 'trip')).toEqual(['plain@market'])
      expect(cards(x)).toHaveLength(0)
    })

    test('a plugin that can approve tool calls: a card with the hooks line and the warning, nothing applied until the tap', async () => {
      const x = await start()
      install('appr@market', hooky('PreToolUse'))
      const r = await mainAdds(x, ['appr@market'])
      expect(r?.ok, r?.text).toBe(true)
      await eventually(() => expect(cards(x)).toHaveLength(1))
      expect(plugins(x, 'trip')).toBeUndefined()
      const c = cards(x)[0] as CardT
      expect(c.body).toContain('appr@market: Hooks: PreToolUse')
      expect(c.warning).toBe(PLUGIN_WORDS.approves)
      await x.app.resolveCard(c, 'primary', c.payload_hash)
      await eventually(() => expect(plugins(x, 'trip')).toEqual(['appr@market']))
    })

    test('a plugin whose hooks cannot be read, or are malformed, or that is not installed: a card with the warning', async () => {
      const x = await start()
      install('bad@market', '{ nope')
      install('odd@market', { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] }) // a bare event table: not the form Claude Code loads
      for (const [key, n] of [
        ['bad@market', 1],
        ['odd@market', 2],
        ['ghost@market', 3],
      ] as const) {
        const r = await mainAdds(x, [key])
        expect(r?.ok, key + (r?.text ?? '')).toBe(true)
        await eventually(() => expect(cards(x)).toHaveLength(n))
        expect((cards(x)[n - 1] as CardT).warning, key).toBe(PLUGIN_WORDS.approves)
      }
      expect(plugins(x, 'trip')).toBeUndefined()
    })

    test('a batch with an ordinary plugin and an approving one: one card for all of it, nothing applied', async () => {
      const x = await start()
      install('plain@market', hooky('Stop'))
      install('appr@market', hooky('PermissionRequest'))
      const r = await mainAdds(x, ['plain@market', 'appr@market'])
      expect(r?.ok, r?.text).toBe(true)
      await eventually(() => expect(cards(x)).toHaveLength(1))
      expect(plugins(x, 'trip')).toBeUndefined()
      const c = cards(x)[0] as CardT
      expect(c.body).toContain('plain@market: Hooks: Stop')
      expect(c.body).toContain('appr@market: Hooks: PermissionRequest')
      expect(c.warning).toBe(PLUGIN_WORDS.approves)
    })

    test('taking plugins off, with the lock off, stays direct', async () => {
      const x = await start()
      install('appr@market', hooky('PreToolUse'))
      const cur = x.bridge.ctx.config.config
      const withList = cur.threads.map((y) => (y.id === 'trip' ? { ...y, plugins: ['appr@market'] } : y))
      expect(x.bridge.ctx.config.applyPatch(cur.rev, { threads: withList }, Date.now(), { agent: true }).ok).toBe(true)
      const r = await mainAdds(x, [])
      expect(r?.ok, r?.text).toBe(true)
      expect(plugins(x, 'trip')).toBeUndefined()
      expect(cards(x)).toHaveLength(0)
    })
  })

  test('the card carries the plugin’s hooks line, and the plain warning when it can approve tool calls', async () => {
    const x = await start({ lock: true })
    const root = join(claudeDirOf, 'plugins', 'cache', 'market', 'notes', '1.0.0')
    put(join(root, 'hooks', 'hooks.json'), {
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] },
    })
    await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: ['notes@market'] }])
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    expect(c.body).toContain('notes@market: Hooks: PreToolUse')
    expect(c.warning).toBe(PLUGIN_WORDS.approves)
  })

  test('a plugin with no approval hook: the hooks line and no warning of that kind; hooks that cannot be read: the warning (fail closed)', async () => {
    const x = await start({ lock: true })
    const root = join(claudeDirOf, 'plugins', 'cache', 'market', 'notes', '1.0.0')
    put(join(root, 'hooks', 'hooks.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } })
    await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: ['notes@market'] }])
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    expect(c.body).toContain('notes@market: Hooks: Stop')
    expect(c.warning).not.toBe(PLUGIN_WORDS.approves)
    writeFileSync(join(root, 'hooks', 'hooks.json'), '{ nope')
    await propose(x, 'work', 'work', [{ path: 'threads.work.plugins', value: ['notes@market'] }])
    await eventually(() => expect(cards(x)).toHaveLength(2))
    const d = cards(x)[1] as CardT
    expect(d.body).toContain(`notes@market: ${PLUGIN_WORDS.hooksUnreadable}`)
    expect(d.warning).toBe(PLUGIN_WORDS.approves)
  })

  test('a thread with no session of its own is refused, and so is a channel plugin by name from any marketplace', async () => {
    const x = await start({ lock: true })
    const plain = await propose(x, 'plain', 'plain', [{ path: 'threads.plain.plugins', value: ['notes@market'] }])
    expect(plain?.ok).toBe(false)
    expect(plain?.text).toContain('has no session of its own')
    for (const key of ['telegram@claude-plugins-official', 'imessage@claude-plugins-official', 'telegram@market']) {
      const r = await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: [key] }])
      expect(r?.ok, key).toBe(false)
      expect(r?.text, key).toContain(PLUGIN_WORDS.channelPlugin(key))
    }
    expect(cards(x)).toHaveLength(0)
  })

  test('the owner can say no: Keep settings writes nothing', async () => {
    const x = await start({ lock: true })
    await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: ['notes@market'] }])
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const c = cards(x)[0] as CardT
    await x.app.resolveCard(c, 'kill', c.payload_hash)
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
    expect(plugins(x, 'trip')).toBeUndefined()
  })

  test('another thread’s list, a name that is not a plugin key, and too long a list are refused, and nothing is drawn', async () => {
    const x = await start({ lock: true })
    for (const [thread_id, value] of [
      ['work', ['notes@market']], // work's list, asked from trip
      ['trip', ['notes']],
      ['trip', ['x;rm -rf@market']],
      ['trip', Array(33).fill('a@b')],
    ] as const) {
      const r = await propose(x, 'trip', thread_id, [{ path: `threads.${thread_id}.plugins`, value }])
      expect(r?.ok, JSON.stringify(value)).toBe(false)
    }
    expect(cards(x)).toHaveLength(0)
  })

  test('a listed plugin that is not installed is still proposed, and the answer says it is skipped until it is installed', async () => {
    const x = await start({ lock: true })
    const r = await propose(x, 'trip', 'trip', [
      { path: 'threads.trip.plugins', value: ['notes@market', 'ghost@market'] },
    ])
    expect(r?.ok, r?.text).toBe(true)
    expect(r?.text).toContain('ghost@market is not installed on this computer yet')
    expect(r?.text).toContain('left out of the launch until it is')
    expect(r?.text).not.toContain('notes@market is not installed')
  })

  test('an empty list takes the plugins off that thread', async () => {
    const x = await start({ lock: true })
    await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: ['notes@market'] }])
    await eventually(() => expect(cards(x)).toHaveLength(1))
    const first = cards(x)[0] as CardT
    await x.app.resolveCard(first, 'primary', first.payload_hash)
    await eventually(() => expect(plugins(x, 'trip')).toEqual(['notes@market']))
    await propose(x, 'trip', 'trip', [{ path: 'threads.trip.plugins', value: [] }])
    await eventually(() => expect(cards(x)).toHaveLength(2))
    const second = cards(x)[1] as CardT
    await x.app.resolveCard(second, 'primary', second.payload_hash)
    await eventually(() => expect(plugins(x, 'trip')).toBeUndefined())
  })
})
