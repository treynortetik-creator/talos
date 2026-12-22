import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { ExecResult } from '../src/exec.ts'
import { AgentPlugins, type PluginDeps } from '../src/plugins/agent-plugins.ts'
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

test('a plugin added to one thread reaches the devices as a config.sync at the new rev', async () => {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      dedicated: { enabled: true },
      threads: [...c.threads, trip],
    })) as never,
  })
  const x = h
  const claudeDir = mkdtempSync(join(tmpdir(), 'cd'))
  dirs.push(claudeDir)
  const loc = join(claudeDir, 'plugins', 'marketplaces', 'market')
  put(join(claudeDir, 'plugins', 'known_marketplaces.json'), {
    market: { source: { source: 'github', repo: 'a/b' }, installLocation: loc },
  })
  put(join(loc, '.claude-plugin', 'marketplace.json'), { plugins: [{ name: 'notes', source: './plugins/notes' }] })
  const run = async (argv: string[]): Promise<ExecResult> => {
    const key = argv[3] as string
    if (argv[2] === 'install') {
      const root = join(claudeDir, 'plugins', 'cache', 'market', 'notes', '1.0.0')
      put(join(claudeDir, 'plugins', 'installed_plugins.json'), {
        version: 2,
        plugins: { [key]: [{ scope: 'user', installPath: root, version: '1.0.0' }] },
      })
      put(join(claudeDir, 'settings.json'), { enabledPlugins: { [key]: true } })
      put(join(root, 'README.md'), 'x')
    }
    if (argv[2] === 'disable') put(join(claudeDir, 'settings.json'), { enabledPlugins: { [key]: false } })
    return { ok: true, stdout: '', code: 0 }
  }
  const deps: PluginDeps = {
    claudeDir: async () => ({ dir: claudeDir, set: true }),
    claudeBin: () => '/usr/bin/claude',
    run,
  }
  const svc = new AgentPlugins(x.bridge.ctx, deps)
  x.bridge.ctx.agentPlugins = svc
  await svc.request('notes', 'market', { thread: 'trip' })
  const card = () =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create')
      .map((f) => (f.frame as { card: CardT }).card)
      .find((c) => (c.payload as { plugin_add?: unknown })?.plugin_add !== undefined)
  await eventually(() => expect(card()).toBeDefined())
  const c = card() as CardT
  const syncsBefore = x.relay.frames.filter(
    (f) => f.direction === 'from_bridge' && f.frame.type === 'config.sync',
  ).length
  await x.app.resolveCard(c, 'primary', c.payload_hash)
  await eventually(() =>
    expect(
      x.relay.frames.some(
        (f) =>
          f.direction === 'from_bridge' &&
          f.frame.type === 'card.update' &&
          f.frame.card_id === c.id &&
          f.frame.state === 'done',
      ),
    ).toBe(true),
  )
  await sleep(t(300))
  await sleep(t(200))
  const cfg = x.bridge.ctx.config.config
  expect((cfg.threads.find((y) => y.id === 'trip') as { plugins?: string[] }).plugins).toEqual(['notes@market'])
  const syncs = x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'config.sync')
    .slice(syncsBefore)
    .map((f) => (f.frame as { rev: number }).rev)
  expect(syncs).toContain(cfg.rev)
})
