import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type CardT,
  newUlid,
  PERMISSION_REPEAT_WARNING,
  type PermissionRequestT,
  permissionCardAllowsPrimary,
} from '@talos-app/protocol'
import { type FakeRelay, permissionFixture, t, waitFor } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { nullLogger } from '../src/log.ts'
import { eventually, HARNESS_START_MS, pushCardResolvePastRelay, startHarness, stopRelay } from './helpers.ts'

setDefaultTimeout(t(30_000)) // a test that starts a harness says HARNESS_START_MS plus its own waits itself
/** A test on startHarness: its start, then the card and verdict waits. */
const LIVE_MS = HARNESS_START_MS + t(45_000)

/** Every frame the bridge wrote before this has reached the relay (its pong comes back on the same socket, in order), and every frame the relay sent before it has REACHED the bridge (its queues may still be working). */
const pinged = async (x: { relay: FakeRelay }) => {
  const nonce = `after-${newUlid().slice(-12)}`
  x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
  await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
}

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
  afterEach(() => h?.stop())
  test('switching off permission relay expires open requests and blocks new ones', async () => {
    h = await live()
    const card = await h.ask(permissionFixture('plain_bash').params)
    h.bridge.ctx.config.config.permission_relay = false
    const relay = h.bridge.ctx.permission
    relay.reconcile()
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
    await relay.onRequest(permissionFixture('write_file').params)
    expect(relay.openCount).toBe(0)
  })

  test(
    'a truncated call carries a warning and hidden characters are visible',
    async () => {
      h = await live()
      const hidden = await h.ask(permissionFixture('elided').params)
      expect(hidden.warning).toBeTruthy()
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
      await h.bridge.inbound?.idle()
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
  test(
    'a verdict that fails to send never reports success; the card fails and the prompt stays open',
    async () => {
      const h = await live()
      try {
        h.bridge.setPermissionSender(async () => {
          throw new Error('pipe closed')
        })
        const fx = permissionFixture('plain_bash').params
        const card = await h.ask(fx)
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
    'after a restart a pending permission card expires: its request id died with the old process',
    async () => {
      const h = await live()
      try {
        const card = await h.ask(permissionFixture('plain_bash').params)
        await h.bridge.stop()
        const second = await Bridge.create({
          env: h.bridge.ctx.env,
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
})
