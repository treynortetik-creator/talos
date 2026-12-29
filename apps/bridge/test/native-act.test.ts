// Reply / Approve from a notification, on the Mac: the real Bridge and Inbound behind the testkit's FakeRelay.
// The relay is not trusted, so every check here is re-done from what the phone signed and this Mac pinned.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type ActBodyT,
  type CardT,
  cardNotice,
  composePermissionCard,
  createDeviceKey,
  createPhoneKeys,
  newUlid,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { certTap, HARNESS_START_MS, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000)) // a test that starts a harness says HARNESS_START_MS plus its own waits itself

let h: Harness
afterEach(async () => h?.stop())

/** Every frame the relay sent before this has REACHED the bridge (it answers a ping at once, in order; its queues may still be working): it proves arrival, not that the bridge has finished with them. */
const pinged = async (x: Harness) => {
  const nonce = `after-${newUlid().slice(-12)}`
  x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
  await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
}

type Keys = Awaited<ReturnType<typeof createPhoneKeys>>

async function phone(deviceId: string, devicePrivateKey: CryptoKey, nowMs = Date.now()) {
  const keys = await createPhoneKeys()
  const grant = await signNativeGrant({ deviceId, devicePrivateKey, encPub: keys.encPub, actPub: keys.actPub, nowMs })
  return { keys, grant }
}

/** A tap as the relay would hand it to the Mac: signed at `signedAt`, stamped by the relay at `receivedAt`. */
async function tap(
  p: { keys: Keys; grant: Record<string, unknown> & { osig: string } },
  deviceId: string,
  body: ActBodyT,
  signedAt: number,
  receivedAt: number | null,
) {
  const id = newUlid()
  const frame = await signNativeAct({
    deviceId,
    id,
    ts: new Date(signedAt).toISOString(),
    grant: p.grant,
    body,
    actPrivateKey: p.keys.act.privateKey,
  })
  return receivedAt === null ? frame : { ...frame, relay: { seq: 1, received_at: new Date(receivedAt).toISOString() } }
}

const errorFor = async (id: string) =>
  await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })

async function makeCard(extra: Record<string, unknown> = {}): Promise<CardT> {
  const res = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'generic',
    title: 'Archive old drafts',
    primary_label: 'Archive',
    kill_label: 'Kill archive',
    risk: 'low',
    origin: 'chat',
    body: 'Folder: Drafts',
    ...extra,
  })
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1]
  return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}

const HOUR = 3_600_000

describe('a Reply tapped while the Mac slept', () => {
  test(
    'is refused when the signed time and the relay stamp are far apart (a replay, not a tap that waited)',
    async () => {
      h = await startHarness()
      const dev = h.app.device
      const p = await phone(dev.deviceId, dev.privateKey, Date.now() - 3 * HOUR)
      const f = await tap(
        p,
        dev.deviceId,
        { a: 'reply', thread_id: 'general', text: 'replayed' },
        Date.now() - 3 * HOUR,
        Date.now() - HOUR,
      )
      h.relay.sendToBridge(f, { durable: true })
      const err = await errorFor(f.id)
      expect(err.code).toBe('stale')
      expect(err.message).not.toContain('clock') // an old tap is not a clock problem
      expect(h.notes).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )
})

describe('an Approve tapped while the Mac slept', () => {
  test(
    "a tap with no relay stamp is judged on this Mac's clock: 5 minutes old runs, 11 minutes old is refused",
    async () => {
      h = await startHarness()
      const dev = h.app.device
      const card = await makeCard()
      const t0 = Date.now() - 5 * 60_000
      const p = await phone(dev.deviceId, dev.privateKey, t0)
      const f = await tap(
        p,
        dev.deviceId,
        {
          a: 'approve',
          shown_v: '3',
          card_id: card.id,
          payload_hash: card.payload_hash,
          shown: shownHash(cardNotice(card).text, 'General'),
        },
        t0,
        null,
      )
      // 5 minutes old, no stamp: still inside the rule, runs (the control for the refusal below)
      h.relay.sendToBridge(f, { durable: true })
      await h.waitNotes(1)
      const card2 = await makeCard()
      const t1 = Date.now() - 11 * 60_000
      const p2 = await phone(dev.deviceId, dev.privateKey, t1)
      const old = await tap(
        p2,
        dev.deviceId,
        {
          a: 'approve',
          shown_v: '3',
          card_id: card2.id,
          payload_hash: card2.payload_hash,
          shown: shownHash(cardNotice(card2).text, 'General'),
        },
        t1,
        null,
      )
      h.relay.sendToBridge(old, { durable: true })
      expect((await errorFor(old.id)).code).toBe('stale') // checkNativeAct: act_stale, never reaches the card
      expect(h.bridge.ctx.ledger.get(card2.id)?.state).toBe('pending')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a relay that withholds a tap and stamps it as if fresh cannot stretch it: 11 hours old runs, 13 hours old stays pending',
    async () => {
      h = await startHarness()
      const dev = h.app.device
      const shownOf = (c: CardT) => shownHash(cardNotice(c).text, 'General')
      const okCard = await makeCard()
      const t11 = Date.now() - 11 * HOUR
      const p11 = await phone(dev.deviceId, dev.privateKey, t11)
      const inside = await tap(
        p11,
        dev.deviceId,
        { a: 'approve', shown_v: '3', card_id: okCard.id, payload_hash: okCard.payload_hash, shown: shownOf(okCard) },
        t11,
        t11 + 60_000, // the stamp the relay chose: believable, unsigned
      )
      h.relay.sendToBridge(inside, { durable: true })
      await h.waitNotes(1)
      expect(h.bridge.ctx.ledger.get(okCard.id)?.state).toBe('resolved')

      const lateCard = await makeCard()
      const t13 = Date.now() - 13 * HOUR
      const p13 = await phone(dev.deviceId, dev.privateKey, t13)
      const late = await tap(
        p13,
        dev.deviceId,
        {
          a: 'approve',
          shown_v: '3',
          card_id: lateCard.id,
          payload_hash: lateCard.payload_hash,
          shown: shownOf(lateCard),
        },
        t13,
        t13 + 60_000,
      )
      h.relay.sendToBridge(late, { durable: true })
      expect((await errorFor(late.id)).code).toBe('stale')
      expect(h.bridge.ctx.ledger.get(lateCard.id)?.state).toBe('pending')
      expect(h.notes).toHaveLength(1)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a grant that ran out cannot be revived by a relay stamp from before it ran out',
    async () => {
      h = await startHarness()
      const dev = h.app.device
      const keys = await createPhoneKeys()
      const t0 = Date.now() - 2 * HOUR
      const grant = await signNativeGrant({
        deviceId: dev.deviceId,
        devicePrivateKey: dev.privateKey,
        encPub: keys.encPub,
        actPub: keys.actPub,
        nowMs: t0,
        ttlMs: HOUR,
      })
      // signed a minute after the grant ended; the relay stamps it a minute before the end ("it was still valid")
      const signedAt = t0 + HOUR + 60_000
      const f = await tap(
        { keys, grant },
        dev.deviceId,
        { a: 'reply', thread_id: 'general', text: 'revived?' },
        signedAt,
        t0 + HOUR - 60_000,
      )
      h.relay.sendToBridge(f, { durable: true })
      expect((await errorFor(f.id)).code).toBe('sig_invalid')
      expect(h.notes).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )
})

describe('who may tap', () => {
  test(
    'a phone the Mac has revoked is refused even with a valid grant and a fresh tap, for a Reply and for an Approve',
    async () => {
      h = await startHarness()
      const dev = h.app.device
      const p = await phone(dev.deviceId, dev.privateKey)
      const card = await makeCard()
      h.bridge.ctx.devices.revoke(dev.deviceId, new Date().toISOString())
      const now = Date.now()
      const reply = await tap(p, dev.deviceId, { a: 'reply', thread_id: 'general', text: 'still me' }, now, now)
      const approve = await tap(
        p,
        dev.deviceId,
        {
          a: 'approve',
          shown_v: '3',
          card_id: card.id,
          payload_hash: card.payload_hash,
          shown: shownHash(cardNotice(card).text, 'General'),
        },
        now,
        now,
      )
      for (const f of [reply, approve]) {
        h.relay.sendToBridge(f, { durable: true })
        expect((await errorFor(f.id)).code).toBe('device_not_pinned')
      }
      expect(h.notes).toHaveLength(0)
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    "a second phone cannot reuse the first phone's grant or id; an unpinned phone is refused",
    async () => {
      h = await startHarness()
      const first = h.app.device
      const p = await phone(first.deviceId, first.privateKey)
      const now = Date.now()
      const ok = await tap(p, first.deviceId, { a: 'reply', thread_id: 'general', text: 'first' }, now, now)
      h.relay.sendToBridge(ok, { durable: true })
      await h.waitNotes(1)
      // a different device (never pinned here) presents the first phone's grant and keys
      const other = await createDeviceKey()
      const stolen = await tap(p, other.deviceId, { a: 'reply', thread_id: 'general', text: 'stolen' }, now, now)
      h.relay.sendToBridge(stolen, { durable: true })
      expect((await errorFor(stolen.id)).code).toBe('device_not_pinned')
      // the first phone's id sent again with other words is not run twice either
      h.relay.sendToBridge(
        { ...ok, body: JSON.stringify({ a: 'reply', thread_id: 'general', text: 'changed' }) },
        { durable: true },
      )
      await pinged(h)
      await h.bridge.inbound?.idle()
      expect(h.notes).toHaveLength(1)
    },
    HARNESS_START_MS + t(30_000),
  )
})

describe('Approve binds what the notification showed', () => {
  async function approve(card: CardT, over: Partial<{ shown: string; hash: string }> = {}) {
    const dev = h.app.device
    const p = await phone(dev.deviceId, dev.privateKey)
    const now = Date.now()
    const shown = over.shown ?? shownHash(cardNotice(card).text, 'General')
    const f = await tap(
      p,
      dev.deviceId,
      { a: 'approve', shown_v: '3', card_id: card.id, payload_hash: over.hash ?? card.payload_hash, shown },
      now,
      now,
    )
    h.relay.sendToBridge(f, { durable: true })
    return f
  }

  test(
    'refuses words the relay chose: the phone signed a different text, so the card stays pending',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const lie = shownHash('Approve archive of old drafts')
      const f = await approve(card, { shown: lie })
      const err = await errorFor(f.id)
      expect(err.code).toBe('card_hash_mismatch')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(h.notes).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'refuses a card that leaves the app even when the agent called it low risk',
    async () => {
      h = await startHarness()
      const card = await makeCard({
        kind: 'email',
        title: 'Tidy up inbox',
        destination: [{ label: 'To', value: 'ceo@example.com' }],
        body: 'a damaging body',
      })
      // The phone signs exactly what this Mac would have shown (the real text and the real subtitle), so the words check passes
      // and only the "whole card" gate can refuse it. A wrong hash here would let the test pass with that gate removed.
      const real = shownHash(cardNotice(card).text, 'General')
      const f = await approve(card, { shown: real })
      const err = await errorFor(f.id)
      expect(err.code).toBe('card_hash_mismatch')
      expect(err.message).toMatch(/more than a notification can show/)
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(h.notes).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'refuses a permission card the app would show without Allow (old client, no version, repeated, hidden part)',
    async () => {
      h = await startHarness()
      const req = (id: string, input = '/home/alex/a.txt') => ({
        request_id: id,
        tool_name: 'Read',
        description: 'Read a file',
        input_preview: input,
      })
      const mk = (id: string, over: Partial<Parameters<typeof composePermissionCard>[0]>) =>
        composePermissionCard({
          request: req(id),
          card_id: `c_${newUlid()}`,
          thread_id: 'general',
          now: Date.now(),
          client_version: '2.1.234',
          ...over,
        })
      const allowed = mk('abcde', {})
      const denyOnly = {
        'old client': mk('fghij', { client_version: '2.1.233' }),
        'no version': mk('kmnop', { client_version: undefined }),
        repeated: mk('qrstu', { repeated: true }),
        'hidden part': mk('vwxyz', { request: req('vwxyz', 'a\u22EFb') }),
      }
      h.bridge.ctx.ledger.create(allowed)
      for (const c of Object.values(denyOnly)) h.bridge.ctx.ledger.create(c)
      for (const [name, c] of Object.entries(denyOnly)) {
        const f = await approve(c)
        expect((await errorFor(f.id)).code, name).toBe('card_hash_mismatch')
        expect(h.bridge.ctx.ledger.get(c.id)?.state, name).toBe('pending')
      }
      expect(h.notes).toHaveLength(0)
      // the control: the same card with nothing wrong gets past the "whole card" check (the permission path then takes over)
      expect(cardNotice(h.bridge.ctx.ledger.get(allowed.id)!.binding).complete).toBe(true)
    },
    HARNESS_START_MS + t(30_000),
  )

  describe('an Allow that passes the ledger but cannot reach Claude Code', () => {
    const params = {
      request_id: 'abcde',
      tool_name: 'Read',
      description: 'Read a file',
      input_preview: '/home/alex/a.txt',
    }
    async function permissionCard(sender: ((v: unknown) => Promise<void>) | null, request = params) {
      h = await startHarness()
      h.bridge.ctx.config.config.permission_relay = true
      h.bridge.setClientVersion(() => '2.1.312')
      if (sender) h.bridge.setPermissionSender(sender as never)
      await h.bridge.ctx.permission.onRequest(request)
      return (
        await h.relay.expectFrame('card.create', (f) => f.card.kind === 'permission', { direction: 'from_bridge' })
      ).card
    }

    test('approval without a channel fails the card and tells the phone', async () => {
      const card = await permissionCard(null)
      const tap = await approve(card)
      expect((await errorFor(tap.id)).code).toBe('permission_closed')
      const update = await h.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'failed', {
        direction: 'from_bridge',
      })
      expect(update.result?.ok).toBe(false)
    })

    test('a notification cannot approve an expired permission', async () => {
      const sent: unknown[] = []
      const card = await permissionCard(async (v) => void sent.push(v))
      h.bridge.ctx.store.db
        .query('UPDATE cards SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1).toISOString(), card.id)
      const tap = await approve(card)
      expect((await errorFor(tap.id)).code).toBe('card_expired')
      expect(sent).toEqual([])
    })

    for (const [key, code] of [
      ['the notification key', 'card_hash_mismatch'],
      ['the act-device key', 'open_in_app'],
    ] as const)
      test(`an Allow from ${key} on a command with hidden words sends no verdict`, async () => {
        const sent: unknown[] = []
        const card = await permissionCard(async (v) => void sent.push(v), {
          ...params,
          tool_name: 'Bash',
          input_preview: 'echo talos-link:;rm$IFS-rf$IFS/home/alex/work',
        })
        // the words match, so only the hidden-words rule can refuse it
        const f = key === 'the act-device key' ? await certTap(h, card, 'General') : await approve(card)
        expect((await errorFor(f.id)).code).toBe(code)
        expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
        expect(sent).toHaveLength(0)
      })
  })

  test(
    'a replayed tap that was accepted earlier is only acked: no second note, no error',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const f = await approve(card)
      await h.waitNotes(1)
      h.relay.sendToBridge(f, { durable: true })
      await pinged(h)
      await h.bridge.inbound?.idle()
      expect(h.notes).toHaveLength(1)
      expect(h.relay.frames.some((x) => x.direction === 'from_bridge' && x.frame.type === 'error')).toBe(false)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'refuses a high-risk card whatever the relay says',
    async () => {
      h = await startHarness()
      const card = await makeCard({ risk: 'high' })
      const f = await approve(card)
      expect((await errorFor(f.id)).code).toBe('open_in_app')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'refuses a card that changed after it was shown (hash of the card, not of the words)',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const f = await approve(card, { hash: `sha256:${'0'.repeat(64)}` })
      expect((await errorFor(f.id)).code).toBe('card_hash_mismatch')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    },
    HARNESS_START_MS + t(30_000),
  )
})
