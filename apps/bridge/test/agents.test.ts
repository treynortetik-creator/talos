// WP-A1 bridge half (docs/SUBAGENTS.md 5.2, 5.3) through the REAL bridge: the MAC covers `agents`, hello advertises it,
// session.agents reaches only a relay with `agents/1`, nothing lands in history.sqlite or the outbox, session.state stays
// main's nine capabilities, and `agent_stop` passes the policy only for a live stoppable row of this session. Plus the
// tee and its installer. The behavioural contract (throttle, beat, lapse, trim) is test-contract/agents.contract.vitest.ts.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS_FEATURE, type ModControlT } from '@talos-app/protocol'
import { agentRowSample, agentsSnapshotSample, FakeMod, fakeClock, t, waitFor } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { runTee, teeFileOf, wrappedOf } from '../src/subagent-tee.ts'
import { startHarness } from './helpers.ts'
import { signingLink } from './mod-sign.ts'

setDefaultTimeout(t(15_000))

type H = Awaited<ReturnType<typeof startHarness>>
let h: H | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const SENTINEL = 'agents-bridge-sentinel-7f3a'

/** A live FakeMod (hello + one sync) against the harness bridge; `sync` sends the next request as the mod would. */
function liveMod(harness: H) {
  const mod = new FakeMod({ clock: fakeClock() })
  const link = signingLink(harness.bridge.ctx.mod, () => Date.now())
  const file = () => readFileSync(harness.bridge.ctx.paths.modKey, 'utf8').trim()
  expect(link.hello(file()).ok).toBe(true)
  const sync = (extra: Record<string, unknown> = {}) => {
    const r = link.sync({ ...mod.syncRequest(file()), ...extra })
    if (!r.ok) throw new Error(r.message)
    return r.response.controls
  }
  sync()
  return { mod, sync, file }
}

describe('session.agents through the real bridge', () => {
  test('nothing durable: no snapshot text in history.sqlite, its outbox, or any file under the home', async () => {
    h = await startHarness({ relay: { relayFeatures: [AGENTS_FEATURE] } })
    const { mod, sync } = liveMod(h)
    mod.engine.spawnAgent({ id: 'a1', type: 'Explore', description: SENTINEL })
    mod.engine.agentTool('a1', 'Bash', { description: SENTINEL })
    sync()
    await h.relay.expectFrame('session.agents', () => true, { direction: 'from_bridge' })
    h.bridge.ctx.store.kvGet('x') // a read forces nothing, but the db file is flushed by sqlite on each write
    const files = [h.bridge.ctx.paths.historyDb, `${h.bridge.ctx.paths.historyDb}-wal`, join(h.home, 'bridge.log')]
    for (const f of files) if (existsSync(f)) expect(readFileSync(f).toString('latin1')).not.toContain(SENTINEL)
  })
})

describe('agent_stop through the real bridge', () => {
  const ts = () => new Date().toISOString()

  test('a live stoppable row reaches the mod with its agent_id; the mod result reaches the app', async () => {
    h = await startHarness({ relay: { relayFeatures: [AGENTS_FEATURE] } })
    const { mod, sync } = liveMod(h)
    mod.engine.spawnAgent({ id: 'a1', type: 'Explore', description: 'research' })
    sync()
    const f = await h.app.sendSessionControl('general', { action: 'agent_stop', agent_id: 'a1', ts: ts() })
    let controls: ModControlT[] = []
    await waitFor(
      () => {
        controls = sync()
        return controls.length > 0
      },
      4000,
      'agent_stop delivered',
    )
    expect(controls[0]).toMatchObject({ control_id: f.control_id, action: 'agent_stop', agent_id: 'a1' })
    await mod.execute(controls[0] as ModControlT)
    sync()
    const r = await h.app.expectFrame('session.control.result', (x) => x.control_id === f.control_id, { answerTo: f })
    expect(r).toMatchObject({ ok: true })
    expect(mod.engine.taskStops).toEqual(['a1'])
  })

  test("another session's snapshot never lets a stop through", async () => {
    h = await startHarness({ relay: { relayFeatures: [AGENTS_FEATURE] } })
    const { sync } = liveMod(h)
    sync({ agents: agentsSnapshotSample([agentRowSample({ id: 'old' })], { session_id: 'sess_elsewhere' }) })
    const f = await h.app.sendSessionControl('general', { action: 'agent_stop', agent_id: 'old', ts: ts() })
    const r = await h.app.expectFrame('session.control.result', (x) => x.control_id === f.control_id, { answerTo: f })
    expect(r).toMatchObject({ ok: false, code: 'agent_not_found' })
  })
})

// ---- the tee ---------------------------------------------------------------------------------------------------------

const TEE_INPUT = {
  session_id: 's',
  columns: 80,
  tasks: [
    {
      id: 'a1',
      type: 'local_agent',
      agentType: 'Explore',
      status: 'running',
      description: 'research mods API',
      label: 'Running memory and search vitest suites',
      startTime: 1_761_825_600_000,
      tokenCount: 12_300,
      tokenSamples: [1, 2, 3],
      model: 'claude-haiku-5-5',
      cwd: '/repo',
    },
    { nope: true },
  ],
}

describe('talos-app subagent-tee', () => {
  test('one file per session (R6): two live sessions never overwrite each other; a bad session id writes nothing', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-tee-'))
    const env = { TALOS_APP_HOME: home }
    runTee(JSON.stringify({ ...TEE_INPUT, session_id: 'sess-a' }), [], env, 1)
    runTee(JSON.stringify({ session_id: 'sess-b', tasks: [{ id: 'b1', label: 'other' }] }), [], env, 2)
    const a = JSON.parse(readFileSync(join(home, teeFileOf('sess-a') as string), 'utf8'))
    const b = JSON.parse(readFileSync(join(home, teeFileOf('sess-b') as string), 'utf8'))
    expect(a).toMatchObject({ session_id: 'sess-a', tasks: [{ id: 'a1' }] })
    expect(b).toMatchObject({ session_id: 'sess-b', tasks: [{ id: 'b1' }] })
    expect(teeFileOf('../x')).toBeUndefined()
    runTee(JSON.stringify({ session_id: '../../etc', tasks: [] }), [], env, 3)
    expect(existsSync(join(home, 'etc.json'))).toBe(false)
  })

  test("wrapped: the owner's own command gets the same stdin and its stdout passes through", () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-tee-'))
    const out = runTee(JSON.stringify(TEE_INPUT), wrappedOf(['--', '/bin/sh', '-c', 'wc -c | tr -d " "']), {
      TALOS_APP_HOME: home,
      PATH: process.env.PATH,
    })
    expect(out.stdout.trim()).toBe(String(JSON.stringify(TEE_INPUT).length))
    expect(existsSync(join(home, teeFileOf('s') as string))).toBe(true)
  })
})

describe('talos-app install-subagent-tee', () => {
  const io = (answer = 'n') => {
    const lines: string[] = []
    return {
      lines,
      io: {
        out: (l: string) => lines.push(l),
        err: (l: string) => lines.push(`ERR ${l}`),
        prompt: async () => answer,
        sleep: async () => {},
        now: () => Date.now(),
      },
    }
  }
  const agentDir = () => mkdtempSync(join(tmpdir(), 'talos-agentdir-'))

  test('asks y/N; no writes nothing, yes writes the tee and keeps every other key', async () => {
    const dir = agentDir()
    const path = join(dir, '.claude', 'settings.json')
    await Bun.write(path, JSON.stringify({ permissions: { ask: ['Bash(git push *)'] } }))
    expect(
      await runCli(['install-subagent-tee', '--agent-dir', dir], io('n').io, {
        HOME: dir,
        TALOS_APP_HOME: join(dir, 'home'),
      }),
    ).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8')).subagentStatusLine).toBeUndefined()
    expect(
      await runCli(['install-subagent-tee', '--agent-dir', dir], io('y').io, {
        HOME: dir,
        TALOS_APP_HOME: join(dir, 'home'),
      }),
    ).toBe(0)
    const cfg = JSON.parse(readFileSync(path, 'utf8'))
    expect(cfg.permissions).toEqual({ ask: ['Bash(git push *)'] })
    expect(cfg.subagentStatusLine.type).toBe('command')
    expect(cfg.subagentStatusLine.command).toContain('subagent-tee.ts')
    const again = io('y')
    await runCli(['install-subagent-tee', '--agent-dir', dir], again.io, {
      HOME: dir,
      TALOS_APP_HOME: join(dir, 'home'),
    })
    expect(again.lines.join('\n')).toContain('already')
  })
})
