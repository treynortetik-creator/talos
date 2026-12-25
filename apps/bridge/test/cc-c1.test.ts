// WP-C1 (docs/CLAUDE-CODE.md C3.1-C3.5, C3.8): a permission prompt Claude Code relays becomes a card on the phone, and an
// owner-signed Allow/Deny becomes the verdict. Driven through the REAL stdio server with the testkit's FakeClaude (which
// models Claude Code's side of the relay: capability gating, first answer wins, repeated ids), the real FakeRelay and a
// FakeApp holding a pinned device key.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  type CardT,
  type JwkP256T,
  newUlid,
  PERMISSION_REPEAT_WARNING,
  type PermissionRequestT,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
  permissionHiddenWarning,
} from '@talos-app/protocol'
import {
  FakeApp,
  FakeClaude,
  FakeRelay,
  loadExampleConfig,
  permissionFixture,
  sleep,
  t,
  waitFor,
} from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { nullLogger } from '../src/log.ts'
import {
  BRIDGE_UP_MS,
  eventually,
  HARNESS_START_MS,
  pushCardResolvePastRelay,
  startHarness,
  stopRelay,
  tempHome,
} from './helpers.ts'

setDefaultTimeout(t(30_000)) // a test that starts a harness says HARNESS_START_MS plus its own waits itself
/** A rig test: Claude Code's stdio server and the relay it starts, the `ready` and config.sync waits (3 s and 10 s at x3), and the test's own waits. */
const RIG_MS = t(90_000)
/** A test on startHarness: its start, then the card and verdict waits. */
const LIVE_MS = HARNESS_START_MS + t(45_000)

/** Every frame the bridge wrote before this has reached the relay (its pong comes back on the same socket, in order), and every frame the relay sent before it has REACHED the bridge (its queues may still be working). */
const pinged = async (x: { relay: FakeRelay }) => {
  const nonce = `after-${newUlid().slice(-12)}`
  x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
  await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
}

const BRIDGE_DIR = resolve(import.meta.dir, '..')
type Rig = { relay: FakeRelay; app: FakeApp; claude: FakeClaude; home: string; stop(): Promise<void> }
const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop()
})

async function rig(opts: { relayOn?: boolean; version?: string; pin?: boolean; others?: string } = {}): Promise<Rig> {
  const relay = await new FakeRelay().start()
  const home = tempHome('talos-cc-c1-')
  mkdirSync(home, { recursive: true })
  const cfg = { ...loadExampleConfig('default'), permission_relay: opts.relayOn ?? true }
  writeFileSync(join(home, 'config.json'), JSON.stringify(cfg), { mode: 0o600 })
  writeFileSync(
    join(home, 'bridge.key'),
    JSON.stringify({
      v: 1,
      pkcs8: relay.bridgeKey.privateKeyPkcs8B64,
      public: relay.bridgeKey.publicKeyB64,
      key_id: relay.bridgeKey.keyId,
    }),
    { mode: 0o600 },
  )
  const app = new FakeApp({ relayWs: relay.wsBase })
  await app.connect()
  const pinned: Record<string, JwkP256T> = opts.pin === false ? {} : { [app.device.deviceId]: app.device.publicJwk }
  writeFileSync(
    join(home, 'devices.json'),
    JSON.stringify({
      version: 1,
      devices: Object.entries(pinned).map(([id, jwk]) => ({ id, name: 'Test', pubkey_jwk: jwk })),
    }),
    { mode: 0o600 },
  )
  const claude = new FakeClaude({
    command: 'bun',
    args: ['run', join(BRIDGE_DIR, 'src', 'server.ts')],
    cwd: BRIDGE_DIR,
    clientVersion: opts.version ?? '2.1.312',
    env: {
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: relay.httpUrl,
      TALOS_APP_BRIDGE: '1',
      TALOS_APP_OTHER_CHANNELS: opts.others ?? '', // never read the developer's own claude command line
    },
  })
  await claude.start()
  const r: Rig = {
    relay,
    app,
    claude,
    home,
    async stop() {
      await claude.stop().catch(() => {})
      await app.close()
      await stopRelay(relay)
    },
  }
  rigs.push(r)
  // the bridge connects to the relay after Claude Code's `initialized`
  await relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: BRIDGE_UP_MS })
  // and its post-ready config.sync is acked: the bridge is in steady state (a positive wait, not a pause)
  const sync = await relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
  await relay.expectFrame('ack', (f) => f.ref === sync.id, { direction: 'to_bridge' })
  return r
}

const cardFor = async (r: Rig, requestId: string): Promise<CardT> =>
  (
    await r.relay.expectFrame(
      'card.create',
      (f) => f.card.kind === 'permission' && (f.card.payload as { request_id?: string })?.request_id === requestId,
      { direction: 'from_bridge' },
    )
  ).card

describe('C3.1-C3.3 the relay through the real stdio server', () => {
  test(
    'with permission_relay off the capability is not declared and no card appears',
    async () => {
      const r = await rig({ relayOn: false })
      const out = await r.claude.openPermission(permissionFixture('plain_bash').params)
      expect(out.relayed).toBe(false)
      await pinged(r) // the request was answered (handled); its pong comes after anything the bridge had written, then a quiet window
      await sleep(50)
      expect(r.relay.frames.some((f) => f.frame.type === 'card.create')).toBe(false)
    },
    RIG_MS,
  )

  test(
    'the raw call first, Allow bound to it; an owner-signed Allow sends allow once, and Deny sends deny',
    async () => {
      const r = await rig()
      const fx = permissionFixture('plain_bash')
      expect((await r.claude.openPermission(fx.params)).relayed).toBe(true)
      const card = await cardFor(r, fx.params.request_id)
      expect(card.kind).toBe('permission')
      expect(card.title).toBe('Allow Bash?')
      expect(card.body?.replace(/\n/g, '')).toBe(fx.params.input_preview)
      expect(card.body_format).toBe('plain')
      expect(card.fields[0]?.value).toBe(fx.params.description)
      expect(card.risk).toBe('low')
      expect(card.origin).toBe('background')
      expect(card.warning).toBeUndefined()
      expect(permissionCardAllowsPrimary(card)).toBe(true)
      await r.app.resolveCard(card, 'primary', card.payload_hash, {
        stepup_token: r.relay.mintStepup(`card:${card.id}`),
      })
      const v = await r.claude.waitForVerdict(fx.params.request_id)
      expect(v).toMatchObject({ behavior: 'allow', outcome: 'applied' })
      expect(r.claude.permissionState(fx.params.request_id)).toBe('allowed')
      // the agent never hears about it: no card_action notification. The window starts when the card is done (the end of the handling).
      const done = await r.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'done', {
        direction: 'from_bridge',
      })
      await sleep(50)
      expect(r.claude.notifications.some((n) => n.meta.kind === 'card_action')).toBe(false)
      expect(done.result?.ok).toBe(true)
      // a replayed resolve cannot make a second verdict
      const again = await r.app.resolveCard(card, 'primary', card.payload_hash, {
        stepup_token: r.relay.mintStepup(`card:${card.id}`),
      })
      // start point: the relay refused the replay itself (it never reaches the bridge); one verdict is already there. Then a quiet window.
      await r.app.expectFrame('error', (f) => f.ref === again.id, { direction: 'in' })
      await sleep(50)
      await eventually(() =>
        expect(r.claude.permissionVerdicts.filter((x) => x.request_id === fx.params.request_id)).toHaveLength(1),
      )
      // the next prompt of the same session, denied
      const other = permissionFixture('write_file')
      await r.claude.openPermission(other.params)
      const second = await cardFor(r, other.params.request_id)
      await r.app.resolveCard(second, 'kill', second.payload_hash)
      expect(await r.claude.waitForVerdict(other.params.request_id)).toMatchObject({
        behavior: 'deny',
        outcome: 'applied',
      })
      expect(r.claude.permissionState(other.params.request_id)).toBe('denied')
    },
    RIG_MS,
  )
})

/** The live bridge in this process with the relay on; `sent` is what would have gone to Claude Code. */
async function live(opts: Parameters<typeof startHarness>[0] = {}) {
  const h = await startHarness(opts)
  h.bridge.ctx.config.config.permission_relay = true
  h.bridge.setClientVersion(() => '2.1.312')
  const sent: Array<{ request_id: string; behavior: string }> = []
  h.bridge.setPermissionSender(async (v) => void sent.push(v as (typeof sent)[number]))
  const ask = async (params: PermissionRequestT) => {
    await h.bridge.ctx.permission.onRequest(params)
    const mine = () =>
      h.relay.frames
        .map((x) => x.frame)
        .filter(
          (f) =>
            f.type === 'card.create' && (f.card.payload as { request_id?: string })?.request_id === params.request_id,
        )
    await waitFor(() => mine().length > 0, 4000, 'the card')
    return (mine().at(-1) as { card: CardT }).card
  }
  const allow = (card: CardT) =>
    h.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: h.relay.mintStepup(`card:${card.id}`) })
  return Object.assign(h, { sent, ask, allow })
}

describe('what a card says, and which taps count', () => {
  let h: Awaited<ReturnType<typeof live>>
  afterEach(() => h.stop())

  test(
    'a cut or unreadable call keeps Allow with the exact note naming the hidden part; hidden characters are shown',
    async () => {
      h = await live()
      for (const name of ['elided', 'unserializable', 'legacy_cut']) {
        const { params } = permissionFixture(name)
        const card = await h.ask(params)
        const reasons = permissionHiddenReasons(params)
        expect(reasons.length, name).toBeGreaterThan(0)
        expect(card.warning, name).toBe(permissionHiddenWarning(reasons))
        expect(permissionCardAllowsPrimary(card), name).toBe(true)
        await h.allow(card)
        await waitFor(
          () => h.sent.some((v) => v.request_id === params.request_id && v.behavior === 'allow'),
          4000,
          name,
        )
      }
      const card = await h.ask({
        request_id: 'bcdfg',
        tool_name: 'Bash',
        description: 'Run the check',
        input_preview: '{"command": "echo ok \u202e~ fr- mr"}',
      })
      expect(card.body).toContain('[U+202E]')
      expect(card.body).not.toContain('\u202e')
      expect(permissionCardAllowsPrimary(card)).toBe(true) // the owner sees every character, so he may approve it
    },
    LIVE_MS,
  )

  test(
    'repeated id: the second card is deny-only and no verdict can reach Claude Code',
    async () => {
      h = await live()
      const { params } = permissionFixture('repeated_id')
      const first = await h.ask(params)
      await h.bridge.ctx.permission.onRequest(params)
      const second = (
        await h.relay.expectFrame('card.create', (f) => f.card.id !== first.id && f.card.kind === 'permission', {
          direction: 'from_bridge',
        })
      ).card
      expect(second.warning).toBe(PERMISSION_REPEAT_WARNING)
      expect(permissionCardAllowsPrimary(second)).toBe(false)
      // the first card's id is poisoned too: Claude Code drops every verdict for it, so none may be sent
      const f = await h.allow(first)
      expect((await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })).code).toBe(
        'permission_closed',
      )
      expect(h.sent).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'only an owner-signed frame approves: an unpinned device and an unsigned frame do nothing',
    async () => {
      h = await live({ pinApp: false })
      const card = await h.ask(permissionFixture('plain_bash').params)
      await h.allow(card) // signed, but this device is not pinned
      await pushCardResolvePastRelay(h, card, card.payload_hash) // and the same past the relay
      h.app.send({
        type: 'card.resolve',
        device_id: h.app.device.deviceId,
        card_id: card.id,
        action: 'primary',
        payload_hash: card.payload_hash,
      }) // no osig at all
      await waitFor(() => h.app.rec.of('error', 'in').length >= 2, 4000, 'the relay to refuse both frames')
      await pinged(h)
      await sleep(50)
      expect(h.sent).toEqual([])
      expect(h.bridge.ctx.permission.openCount).toBe(1)
    },
    LIVE_MS,
  )

  test(
    'two prompts at once stay independent, and a wrong hash answers neither',
    async () => {
      h = await live()
      const a = permissionFixture('plain_bash').params
      const b = permissionFixture('write_file').params
      const ca = await h.ask(a)
      const cb = await h.ask(b)
      const f = await pushCardResolvePastRelay(h, ca, `sha256:${'a'.repeat(64)}`)
      expect((await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })).code).toBe(
        'card_hash_mismatch',
      )
      expect(h.sent).toEqual([])
      await h.allow(cb)
      await waitFor(() => h.sent.length === 1, 4000, 'the first verdict')
      await h.app.resolveCard(ca, 'kill', ca.payload_hash)
      await waitFor(() => h.sent.length === 2, 4000, 'the second verdict')
      expect(h.sent).toMatchObject([
        { request_id: b.request_id, behavior: 'allow' },
        { request_id: a.request_id, behavior: 'deny' },
      ])
    },
    LIVE_MS,
  )
})

describe('fail closed on errors, timeouts and restarts', () => {
  const waitCard = async (h: Awaited<ReturnType<typeof live>>, id: string) =>
    (
      await h.relay.expectFrame('card.create', (f) => (f.card.payload as { request_id?: string })?.request_id === id, {
        direction: 'from_bridge',
      })
    ).card

  test(
    'a verdict that fails to send never reports success; the card fails and the prompt stays open',
    async () => {
      const h = await live()
      try {
        h.bridge.setPermissionSender(async () => {
          throw new Error('pipe closed')
        })
        const fx = permissionFixture('plain_bash').params
        await h.bridge.ctx.permission.onRequest(fx)
        const card = await waitCard(h, fx.request_id)
        await h.app.resolveCard(card, 'primary', card.payload_hash, {
          stepup_token: h.relay.mintStepup(`card:${card.id}`),
        })
        const u = await h.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'failed', {
          direction: 'from_bridge',
        })
        expect(u.reason).toBe('send_failed')
      } finally {
        await h.stop()
      }
    },
    LIVE_MS,
  )

  test(
    'a request that is not in the documented format is ignored: no card, no verdict',
    async () => {
      const h = await live()
      try {
        const sent: unknown[] = []
        h.bridge.setPermissionSender(async (v) => void sent.push(v))
        for (const bad of [
          {},
          null,
          'abcde',
          { request_id: 'abcdl', tool_name: 'Bash', description: 'x', input_preview: '{}' }, // an `l` is never in an id
          { request_id: 'abcde', tool_name: '', description: 'x', input_preview: '{}' },
          { request_id: 'abcde', tool_name: 'Bash', description: 1, input_preview: '{}' },
        ])
          await h.bridge.ctx.permission.onRequest(bad)
        await pinged(h) // the pong comes back on the bridge's socket after anything it had written; then a quiet window
        await sleep(50)
        expect(h.relay.frames.some((f) => f.frame.type === 'card.create')).toBe(false)
        expect(sent).toEqual([])
      } finally {
        await h.stop()
      }
    },
    LIVE_MS,
  )

  test(
    'a card that cannot be delivered closes its id; nothing is left to answer',
    async () => {
      const h = await live()
      try {
        const sent: unknown[] = []
        h.bridge.setPermissionSender(async (v) => void sent.push(v))
        h.bridge.ctx.transport.sendDurable = async () => {
          throw new Error('relay rejected')
        }
        await h.bridge.ctx.permission.onRequest(permissionFixture('plain_bash').params)
        expect(h.bridge.ctx.permission.openCount).toBe(0)
        expect(h.bridge.ctx.ledger.list('pending')).toHaveLength(0)
      } finally {
        await h.stop()
      }
    },
    LIVE_MS,
  )

  test(
    'after a restart a pending permission card expires: its request id died with the old process',
    async () => {
      const h = await live()
      try {
        h.bridge.setPermissionSender(async () => {})
        const fx = permissionFixture('plain_bash').params
        await h.bridge.ctx.permission.onRequest(fx)
        const card = await waitCard(h, fx.request_id)
        // A real restart: the first process stops, a second Bridge opens the same folder and starts. Nothing here calls the
        // sweep by hand, so it only passes if Bridge.start() itself runs it.
        await h.bridge.stop()
        const second = await Bridge.create({
          env: loadEnv({
            TALOS_APP_HOME: h.home,
            TALOS_APP_RELAY_URL: h.relay.httpUrl,
            TALOS_APP_BRIDGE: '1',
          }),
          logger: nullLogger,
          inbound: { settleMs: 20, maxSettleMs: 200 },
        })
        try {
          second.setEmit(async () => {})
          // The relay stays on across the restart, so the off-switch cleanup cannot be what closes the card.
          second.ctx.config.config.permission_relay = true
          second.setClientVersion(() => '2.1.312')
          second.start()
          await eventually(() => expect(second.ctx.ledger.get(card.id)?.state).toBe('expired'))
          await h.relay.expectFrame(
            'card.update',
            (f) => f.card_id === card.id && f.state === 'expired' && f.reason === 'session_ended',
            { direction: 'from_bridge' },
          )
        } finally {
          await second.stop()
        }
      } finally {
        await h.app.close()
        await stopRelay(h.relay)
      }
    },
    LIVE_MS,
  )

  test(
    'card expiry closes the id and the agent is not told',
    async () => {
      const h = await live()
      try {
        h.bridge.setPermissionSender(async () => {})
        const fx = permissionFixture('plain_bash').params
        await h.bridge.ctx.permission.onRequest(fx)
        const card = await waitCard(h, fx.request_id)
        await h.bridge.expiry.expire(card.id, 'expired')
        expect(h.bridge.ctx.permission.openCount).toBe(0)
        expect(h.notes.some((n) => n.meta.kind === 'card_action')).toBe(false)
        const f = await pushCardResolvePastRelay(h, card, card.payload_hash) // the relay itself answers card_expired
        expect((await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })).code).toBe(
          'permission_closed',
        )
      } finally {
        await h.stop()
      }
    },
    LIVE_MS,
  )
})
