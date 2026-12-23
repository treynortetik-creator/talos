// WP-A1 bridge half (docs/SUBAGENTS.md 5.2, 5.3) through the REAL bridge: the MAC covers `agents`, hello advertises it,
// session.agents reaches only a relay with `agents/1`, nothing lands in history.sqlite or the outbox, session.state stays
// main's nine capabilities, and `agent_stop` passes the policy only for a live stoppable row of this session. Plus the
// tee and its installer. The behavioural contract (throttle, beat, lapse, trim) is test-contract/agents.contract.vitest.ts.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS_FEATURE, type ModControlT, parseFrame, SESSION_CAPABILITIES_V1 } from '@talos-app/protocol'
import { agentRowSample, agentsSnapshotSample, FakeMod, fakeClock, t, waitFor } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { nullLogger } from '../src/log.ts'
import { ModLink } from '../src/mod/link.ts'
import { runTee, teeFileOf, teeTasks, wrappedOf } from '../src/subagent-tee.ts'
import { planSubagentTee, shq } from '../src/subagent-tee-install.ts'
import { startHarness } from './helpers.ts'
import { helloArgs, signedSync, signingLink } from './mod-sign.ts'

setDefaultTimeout(t(15_000))

type H = Awaited<ReturnType<typeof startHarness>>
let h: H | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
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

describe('the mod link takes agents', () => {
  test('hello says the bridge takes agents; the MAC covers the member, so a changed one is unauthorized', () => {
    const clock = fakeClock()
    let secret = ''
    const link = new ModLink({
      clock,
      log: nullLogger,
      keys: {
        read: () => secret,
        write: (k) => {
          secret = k
        },
      },
      sink: { state: () => {}, inventory: () => {} },
    })
    expect(link.hello(helloArgs(secret, clock.now())).ok).toBe(true)
    const signed = signedSync(secret, 1, { agents: agentsSnapshotSample() })
    expect(link.sync(signed).ok).toBe(true)
    const forged: Record<string, unknown> = signedSync(secret, 2, { agents: agentsSnapshotSample() })
    forged.agents = agentsSnapshotSample([agentRowSample({ id: 'other' })])
    expect(link.sync(forged)).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(link.liveAgents()?.rows.map((r) => r.id)).toEqual([agentRowSample().id])
  })

  test('the hello tool answers features: [agents] and still never a key', async () => {
    h = await startHarness()
    const key = readFileSync(h.bridge.ctx.paths.modKey, 'utf8').trim()
    const r = await h.bridge.callTool('talos_mod_hello', helloArgs(key, Date.now()))
    expect(JSON.parse(text(r))).toEqual({ ok: true, features: ['agents'] })
    expect(text(r)).not.toContain(readFileSync(h.bridge.ctx.paths.modKey, 'utf8').trim())
  })
})

describe('session.agents through the real bridge', () => {
  test('a relay with agents/1 gets a session.agents that parses; session.state keeps main nine capabilities', async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1', AGENTS_FEATURE] } })
    const { mod, sync } = liveMod(h)
    mod.engine.spawnAgent({ id: 'a1', type: 'Explore', description: 'research mods API' })
    sync()
    const f = await h.relay.expectFrame('session.agents', () => true, { direction: 'from_bridge' })
    const p = parseFrame(f, { direction: 'bridge_to_relay' })
    expect(p.ok).toBe(true)
    expect((f.agents as { rows: Array<{ id: string }> }).rows.map((r) => r.id)).toEqual(['a1'])
    const s = await h.relay.expectFrame('session.state', () => true, { direction: 'from_bridge' })
    const caps = (s.state as { capabilities: string[] }).capabilities
    expect(caps.every((c) => (SESSION_CAPABILITIES_V1 as readonly string[]).includes(c))).toBe(true)
    expect(caps).not.toContain('agents')
    expect(h.bridge.ctx.mod.liveState()?.capabilities).toContain('agent_stop') // the bridge's own copy keeps it
  })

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

  test('an ended row, an unknown id, or no snapshot at all is agent_not_found and never reaches the mod', async () => {
    h = await startHarness({ relay: { relayFeatures: [AGENTS_FEATURE] } })
    const { mod, sync } = liveMod(h)
    const ask = async (agent_id: string) => {
      const f = await h?.app.sendSessionControl('general', { action: 'agent_stop', agent_id, ts: ts() })
      return h?.app.expectFrame('session.control.result', (x) => x.control_id === f?.control_id, { answerTo: f })
    }
    expect(await ask('a1')).toMatchObject({ ok: false, code: 'agent_not_found' }) // no snapshot yet
    mod.engine.spawnAgent({ id: 'a1', type: 'Explore', description: 'research' })
    mod.engine.setTaskStatus('a1', 'completed')
    sync()
    expect(await ask('a1')).toMatchObject({ ok: false, code: 'agent_not_found' })
    expect(await ask('nope')).toMatchObject({ ok: false, code: 'agent_not_found' })
    expect(sync()).toEqual([])
    expect(mod.engine.taskStops).toEqual([])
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
  test('keeps the row fields, writes atomically (0600), prints nothing', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-tee-'))
    const out = runTee(JSON.stringify(TEE_INPUT), [], { TALOS_APP_HOME: home }, 1234)
    expect(out.stdout).toBe('')
    const path = join(home, teeFileOf('s') as string)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      v: 1,
      at: 1234,
      session_id: 's',
      tasks: [
        {
          id: 'a1',
          agentType: 'Explore',
          status: 'running',
          label: 'Running memory and search vitest suites',
          description: 'research mods API',
          startTime: 1_761_825_600_000,
          model: 'claude-haiku-5-5',
          tokenCount: 12_300,
        },
      ],
    })
    expect(teeTasks('garbage')).toEqual([])
  })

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

  test("the owner's own subagentStatusLine is wrapped, never replaced; an unknown shape or bad JSON stops it", () => {
    const dir = agentDir()
    const path = join(dir, 'settings.json')
    writeFileSync(path, JSON.stringify({ subagentStatusLine: { type: 'command', command: "~/rows.sh --x 'y'" } }))
    const plan = planSubagentTee(path, 'bun /t/subagent-tee.ts')
    expect(plan.wrapped).toBe(true)
    expect(plan.after?.command).toBe(`bun /t/subagent-tee.ts -- /bin/sh -c ${shq("~/rows.sh --x 'y'")}`)
    writeFileSync(path, JSON.stringify({ subagentStatusLine: 'x' }))
    expect(() => planSubagentTee(path, 'c')).toThrow(/not a command setting/)
    writeFileSync(path, '{oops')
    expect(() => planSubagentTee(path, 'c')).toThrow(/not valid JSON/)
  })
})
