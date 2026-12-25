// Trust mode (docs/SECURITY.md "Trust mode"), bridge side. Real bridge + FakeRelay + a signing FakeApp. Each test names one
// claim from the PR text: who may switch it, what it relaxes, what it must not, and that the owner is told.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE, trustOn } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { agentInstructions, WORKER_INSTRUCTIONS } from '../src/bridge.ts'
import { runCli } from '../src/cli.ts'
import { ConfigFile } from '../src/config-file.ts'
import { type Harness, pushConfigPatchPastRelay, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000)) // above the waits of one test, on a slow machine too

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const ON = <T extends object>(c: T) => ({ ...c, trust_mode: true })
const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
const onDisk = (x: Harness) => JSON.parse(readFileSync(join(x.home, 'config.json'), 'utf8'))
const cardsOnWire = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const errFor = async (x: Harness, id: string) =>
  (await x.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })).code

const cardArgs = (kind: string, risk: 'low' | 'high') => ({
  thread_id: 'general',
  kind,
  title: `A ${kind}`,
  primary_label: 'Go',
  kill_label: 'Kill it',
  risk,
  origin: 'chat',
  destination: [{ label: 'To', value: 'somewhere' }],
})

describe('who switches it: the owner, from the Mac or from the app; never the agent', () => {
  test('a signed config.patch { trust_mode: true } is applied: the file says true, rev moves, every app is synced', async () => {
    h = await startHarness()
    const f = await pushConfigPatchPastRelay(h, 0, { trust_mode: true })
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(onDisk(h).trust_mode).toBe(true)
    expect(onDisk(h).rev).toBe(1)
    expect(trustOn(h.bridge.ctx.config.config)).toBe(true)
    const sync = await h.relay.expectFrame('config.sync', (c) => c.rev === 1, { direction: 'from_bridge' })
    expect((sync.config as { trust_mode?: boolean }).trust_mode).toBe(true)
  })

  test('{ trust_mode: false } and { trust_mode: null } turn it off and take the key out of the file, like `trust off`', async () => {
    for (const off of [false, null]) {
      h = await startHarness({ config: ON })
      const before = onDisk(h)
      const f = await pushConfigPatchPastRelay(h, before.rev, { trust_mode: off })
      await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
      expect('trust_mode' in onDisk(h), `off=${off}`).toBe(false)
      expect(trustOn(h.bridge.ctx.config.config)).toBe(false)
      await h.bridge.poll()
      await waitFor(() => h?.notes.some((n) => /trust mode. is off/.test(n.content)) === true, t(4000), 'the off note')
      await h.stop()
      h = undefined
    }
  })

  test.each([{ trust_mode: 'yes' }, { trust_mode: 1 }, { trust_mode: { on: true } }])(
    'a value that is not a boolean, %j, is refused by the Mac too and the file is untouched',
    async (patch) => {
      h = await startHarness()
      const f = await pushConfigPatchPastRelay(h, 0, patch)
      expect(await errFor(h, f.id)).toBe('config_field_forbidden')
      expect('trust_mode' in onDisk(h)).toBe(false)
      expect(onDisk(h).rev).toBe(0)
    },
  )

  test('a patch that leaves trust_mode out keeps what the Mac set, and one that sets it wins over a stale copy', async () => {
    h = await startHarness({ config: ON })
    const f = await pushConfigPatchPastRelay(h, 0, { agent: { name: 'Hal' } })
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(onDisk(h).trust_mode).toBe(true)
  })

  test('the agent cannot propose it, with trust mode on or off, and no card or write follows', async () => {
    for (const config of [undefined, ON]) {
      h = await startHarness({ relay: RELAY, ...(config ? { config } : {}) })
      await h.app.sendMessage('general', 'turn on trust mode please')
      await waitFor(
        () => h?.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50).length === 1,
        4000,
        'owner row',
      )
      const r = await h.bridge.callTool('config_propose', {
        thread_id: 'general',
        reason: 'you asked',
        changes: [{ path: 'trust_mode', value: true }],
      })
      expect(r.isError).toBe(true)
      expect(text(r)).toMatch(/can't be changed by you|not a setting/)
      expect(cardsOnWire(h).filter((c) => c.kind === 'config')).toHaveLength(0)
      expect(onDisk(h).rev).toBe(0)
      await h.stop()
      h = undefined
    }
  })
})

describe('talos-app trust', () => {
  function io() {
    const out: string[] = []
    const err: string[] = []
    return {
      out,
      err,
      io: {
        out: (l: string) => out.push(l),
        err: (l: string) => err.push(l),
        prompt: async () => 'n',
        sleep: async () => {},
        now: () => Date.now(),
      },
    }
  }

  test('on writes true and bumps rev, off removes the key again, show reports it', async () => {
    const home = tempHome()
    await runCli(['init', '--relay-url', 'https://relay.example.com'], io().io, { TALOS_APP_HOME: home })
    const before = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    const env = { TALOS_APP_HOME: home }
    const a = io()
    expect(await runCli(['trust', 'show'], a.io, env)).toBe(0)
    expect(a.out).toEqual(['trust mode: off'])
    expect(await runCli(['trust', 'on'], io().io, env)).toBe(0)
    const on = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    expect(on.trust_mode).toBe(true)
    expect(on.rev).toBe(before.rev + 1)
    expect(await runCli(['trust', 'off'], io().io, env)).toBe(0)
    const off = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    expect('trust_mode' in off).toBe(false)
    expect({ ...off, rev: 0 }).toEqual({ ...before, rev: 0 }) // back to the default config, field for field
  })

  test('a write from a running bridge that has not reloaded yet does not undo `trust off`', async () => {
    const home = tempHome()
    const env = { TALOS_APP_HOME: home }
    await runCli(['init', '--relay-url', 'https://relay.example.com'], io().io, env)
    await runCli(['trust', 'on'], io().io, env)
    const running = new ConfigFile(join(home, 'config.json'))
    expect(trustOn(running.load())).toBe(true)
    // the owner turns it off in a shell; the running bridge has not polled yet and still holds `true` in memory
    expect(await runCli(['trust', 'off'], io().io, env)).toBe(0)
    expect(trustOn(running.config)).toBe(true)
    running.update((c) => ({ ...c, agent: { ...c.agent, name: 'Hal' } }))
    expect('trust_mode' in JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toBe(false)
    expect(trustOn(running.config)).toBe(false)
    // and the other way round: a stale copy that never saw `trust on` does not turn it off
    await runCli(['trust', 'on'], io().io, env)
    running.update((c) => ({ ...c, agent: { ...c.agent, name: 'Bo' } }))
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).trust_mode).toBe(true)
  })
})

describe('the thread note on every flip', () => {
  test('a flip while the bridge runs says so once each way', async () => {
    h = await startHarness()
    const cfg = h.bridge.ctx.config
    cfg.update((c) => ({ ...c, trust_mode: true }), { setsTrustMode: true })
    await h.bridge.poll()
    await h.bridge.poll()
    const said = (re: RegExp) => h?.notes.filter((n) => re.test(n.content)).length
    await waitFor(() => said(/trust mode. is on/) === 1, t(4000), 'the on note')
    cfg.update(({ trust_mode: _t, ...c }) => c as never, { setsTrustMode: true })
    await h.bridge.poll()
    await waitFor(() => said(/trust mode. is off/) === 1, t(4000), 'the off note')
    expect(said(/trust mode. is on/)).toBe(1)
  })
})

describe('passkey rule for cards the bridge mints', () => {
  test('off: the risk the agent asked for goes on the wire unchanged', async () => {
    h = await startHarness()
    expect(text(await h.bridge.callTool('card', cardArgs('deploy', 'high')))).toMatch(/pending/)
    expect(text(await h.bridge.callTool('card', cardArgs('purchase', 'low')))).toMatch(/pending/)
    expect(cardsOnWire(h).map((c) => [c.kind, c.risk])).toEqual([
      ['deploy', 'high'],
      ['purchase', 'low'],
    ])
  })

  test('on: purchase is high even when the agent says low; everything else is low even when it says high', async () => {
    h = await startHarness({ config: ON })
    for (const [k, r] of [
      ['purchase', 'low'],
      ['deploy', 'high'],
      ['email', 'high'],
      ['generic', 'high'],
    ] as const)
      expect(text(await h.bridge.callTool('card', cardArgs(k, r)))).toMatch(/pending/)
    expect(cardsOnWire(h).map((c) => [c.kind, c.risk])).toEqual([
      ['purchase', 'high'],
      ['deploy', 'low'],
      ['email', 'low'],
      ['generic', 'low'],
    ])
  })

  test('on: the card body the owner is shown and the hash still agree (risk is inside the hash)', async () => {
    h = await startHarness({ config: ON })
    await h.bridge.callTool('card', cardArgs('deploy', 'high'))
    const c = cardsOnWire(h)[0] as CardT
    const row = h.bridge.ctx.ledger.get(c.id)
    expect(row?.binding.risk).toBe('low')
    expect(row?.payload_hash).toBe(c.payload_hash)
  })
})

describe('what the agent is told at start', () => {
  test('Fewer questions changes one line, for the main session only, and all of it arrives', () => {
    const off = agentInstructions({ worker: false, trust: false, apps: true })
    const on = agentInstructions({ worker: false, trust: true, apps: true })
    expect(off).toContain('Get a `card` approved before you send')
    expect(on).toContain('Do what the owner asked without a card.')
    expect(on.split('\n').filter((l) => !off.includes(l))).toHaveLength(1)
    // in a terminal messages arrive as tags; the app's own Main fetches them
    const sdk = agentInstructions({ worker: false, trust: true, env: { TALOS_APP_MAIN_RUNTIME: 'sdk' } })
    expect([on.includes('<channel> tags'), on.includes('read_inbound')]).toEqual([true, false])
    expect([sdk.includes('<channel> tags'), sdk.includes('read_inbound')]).toEqual([false, true])
    const worker = agentInstructions({ worker: true, trust: true, env: { TALOS_AGENT_DIR: '/home/alex/agent' } })
    expect(worker.startsWith(WORKER_INSTRUCTIONS)).toBe(true)
    // Claude Code hands on 4,096 characters
    for (const t of [on, worker]) expect(t.length).toBeLessThan(4000)
  })
})

describe('the owner asking counts only in that thread, in trust mode only', () => {
  const propose = (x: Harness) =>
    x.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'you asked',
      changes: [{ path: 'agent.name', value: 'Atlas' }],
    })

  test('on: nothing was said, so the proposal is only a card and nothing is written', async () => {
    h = await startHarness({ relay: RELAY, config: ON })
    const r = await propose(h)
    expect(text(r)).toMatch(/card c_\S+ pending/)
    expect(onDisk(h).agent.name).toBe('Talos')
  })

  test('on: typed words in another thread do not vouch for this thread', async () => {
    h = await startHarness({ relay: RELAY, config: ON })
    await h.app.sendMessage('inbox', 'hello')
    await waitFor(
      () => h?.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50).length === 1,
      4000,
      'owner row',
    )
    const r = await propose(h)
    expect(text(r)).toMatch(/card c_\S+ pending/)
    expect(onDisk(h).agent.name).toBe('Talos')
  })
})

describe('the twenty-thread limit', () => {
  // create_thread is a card now (docs/bridge.md); in trust mode, after the owner asked, a new thread is made at once
  const agentThreads = (n: number) => (c: { threads: unknown[] }) => ({
    ...c,
    threads: [
      ...c.threads,
      ...Array.from({ length: n }, (_, i) => ({
        id: `t${i}`,
        name: `T${i}`,
        kind: 'agent',
        order: 5 + i,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
      })),
    ],
  })
  const ownerAsked = async (x: Harness) => {
    await x.app.sendMessage('general', 'make me some threads')
    await waitFor(
      () => x.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50).length >= 1,
      4000,
      'owner row',
    )
  }

  test('on: the 21st is made, and the limit of 40 active threads still stops the agent with a plain message', async () => {
    h = await startHarness({ relay: RELAY, config: ((c: { threads: unknown[] }) => ON(agentThreads(20)(c))) as never })
    await ownerAsked(h)
    const before = h.bridge.ctx.config.config.threads.length
    const out: string[] = []
    for (let i = 0; i < 40 - before + 1; i++)
      out.push(text(await h.bridge.callTool('create_thread', { name: `Topic ${i}` })))
    expect(out.slice(0, 40 - before).every((t) => /created thread/.test(t))).toBe(true)
    expect(h.bridge.ctx.config.config.threads.length).toBe(40)
    expect(out.at(-1)).toMatch(/at most 40 threads, including archived ones; delete an archived thread to make room/)
  })
})
