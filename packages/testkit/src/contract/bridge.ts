import { ChannelMeta, type JwkP256T, parseFrame } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeApp } from '../fake-app.ts'
import { FakeRelay } from '../fake-relay.ts'
import { sleep } from '../frame-utils.ts'
import type { BridgeHandle, BridgeHarness } from './harness.ts'
import { SPEC_CORE_TOOLS } from './spec-tools.ts'

const MARKER = /<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]{16}">>>/

/**
 * Bridge contract (run by WP5 against the real bridge): FakeRelay drives it (and enforces the Ed25519 hello and HTTP
 * signatures with `relay.bridgeKey`, which the harness installs in the bridge), FakeClaude asserts notification shapes
 * against the protocol's `ChannelMeta`.
 */
export function defineBridgeContract(name: string, harness: BridgeHarness) {
  describe(`bridge contract: ${name}`, () => {
    let relay: FakeRelay
    let app: FakeApp
    let bridge: BridgeHandle
    let pinned: Record<string, JwkP256T>

    beforeEach(async () => {
      relay = await new FakeRelay().start()
      app = new FakeApp({ relayWs: relay.wsBase })
      await app.connect()
      pinned = { [app.device.deviceId]: app.device.publicJwk }
      bridge = await harness.launch(relay, pinned)
      // the relay only lets a bridge in with the right Ed25519 signature and key_id, so this proves both
      await relay.rec.expectFrame('hello', (f) => f.role === 'bridge', { direction: 'from_bridge' })
      await relay.rec.expectFrame('ready', () => true, { direction: 'to_bridge' })
    })
    afterEach(async () => {
      await bridge.stop()
      await app.close()
      await relay.stop()
    })

    const hookEvent = (summary: string) => ({
      type: 'hook.event',
      delivery: 'live',
      event: {
        id: 'e_01JBF3V7Q8K2M4N6P8R0S2T4V6',
        source: 'github',
        connection: 'cn_8fK2aBcDeFgHiJkLmNoPqR',
        kind: 'github.review_requested',
        title: 'Review requested',
        summary,
        actor: { name: 'octocat' },
        ts: new Date().toISOString(),
        thread: 'inbox',
        work: false,
        priority: 'high',
        dedup_key: 'github:test',
      },
    })

    it('declares the channel capability and exposes all 12 tools of spec 4.4', async () => {
      expect(bridge.claude.serverCapabilities?.experimental).toHaveProperty('claude/channel')
      const tools = (await bridge.claude.listTools()).map((t) => t.name)
      for (const t of SPEC_CORE_TOOLS) expect(tools, `tool ${t}`).toContain(t)
    })

    it('a signed message becomes a channel notification whose meta passes ChannelMeta', async () => {
      await app.sendMessage('general', 'hello bridge')
      const n = await bridge.claude.waitForNotification((x) => x.meta.kind === 'text')
      expect(n.content).toContain('hello bridge')
      const meta = ChannelMeta.parse(n.meta)
      expect(meta.thread_id).toBe('general')
      expect(meta.chat_id).toBe('general')
      expect(meta.trust).toBe('owner')
    })

    it('reply tool -> reply frame in the same thread', async () => {
      await bridge.claude.callTool('reply', { thread_id: 'general', text: 'from claude' })
      const f = await relay.expectFrame('reply', (r) => r.message.text === 'from claude', { direction: 'from_bridge' })
      expect(f.message.thread_id).toBe('general')
      expect(parseFrame(f, { direction: 'bridge_to_relay' }).ok).toBe(true)
    })

    it('reply to an unknown thread is an error that lists valid ids', async () => {
      const res = await bridge.claude.callTool('reply', { thread_id: 'nope', text: 'x' })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toContain('general')
    })

    it('a message from an unpinned device is not delivered: error, then acked consumed, no notification', async () => {
      const rogue = new FakeApp({ relayWs: relay.wsBase })
      await rogue.connect()
      const sent = await rogue.sendMessage('general', 'let me in')
      const err = await relay.expectFrame('error', (f) => f.ref === sent.id, { direction: 'from_bridge' })
      expect(['sig_invalid', 'device_not_pinned']).toContain(err.code)
      await relay.expectFrame('ack', (f) => f.ref === sent.id && f.stage === 'consumed', { direction: 'from_bridge' })
      await sleep(150)
      expect(bridge.claude.notifications.some((n) => n.content.includes('let me in'))).toBe(false)
      await rogue.close()
    })

    describe('signed history reads', () => {
      const SECRET = 'contract-history-secret'
      const pages = () => relay.frames.filter((r) => r.direction === 'from_bridge' && r.frame.type === 'history.page')
      const seedHistory = async () => {
        await app.sendMessage('general', SECRET)
        await bridge.claude.waitForNotification((x) => x.content.includes(SECRET))
      }

      it('an unsigned history.request (an old app) gets an error that says to update, and no data', async () => {
        await seedHistory()
        const req = app.send({ type: 'history.request', request_id: 'r-old-app', thread_id: 'general', limit: 20 })
        const err = await relay.expectFrame('error', (f) => f.ref === req.id, { direction: 'from_bridge' })
        expect(err.code).toBe('bad_frame')
        expect(err.message.toLowerCase()).toContain('update')
        await sleep(150)
        expect(pages()).toHaveLength(0)
        expect(JSON.stringify(err)).not.toContain(SECRET)
      })

      it('a history.request changed after signing, or signed by an unpinned device, gets no data', async () => {
        await seedHistory()
        const good = await app.buildHistoryRequest('general', { limit: 5 })
        app.sendRaw(JSON.stringify({ ...good, limit: 100 }))
        await relay.expectFrame('error', (f) => f.ref === good.id, { direction: 'from_bridge' })
        const rogue = new FakeApp({ relayWs: relay.wsBase })
        await rogue.connect()
        const theirs = await rogue.sendHistoryRequest('general', { limit: 20 })
        await relay.expectFrame('error', (f) => f.ref === theirs.id, { direction: 'from_bridge' })
        await sleep(150)
        expect(pages()).toHaveLength(0)
        await rogue.close()
      })
    })

    it('a digest is one external notification with batch_count', async () => {
      relay.sendToBridge({
        type: 'hook.digest',
        window: { start: new Date(Date.now() - 3600_000).toISOString(), end: new Date().toISOString() },
        threads: [{ thread_id: 'inbox', counts: { github: 2 } }],
        events: [hookEvent('a').event, { ...hookEvent('b').event, id: 'e_01JBF3V7Q8K2M4N6P8R0S2T4V7' }],
      })
      const n = await bridge.claude.waitForNotification((x) => x.meta.kind === 'hook_digest')
      const meta = ChannelMeta.parse(n.meta)
      expect(meta.trust).toBe('external')
      expect(meta.batch_count).toBe('2')
      expect(n.content).toMatch(MARKER)
    })

    it.each(['kill', 'revise'] as const)(
      'a %s ends the card: resolved, then done, with the owner action kept and no result (nothing ran)',
      async (action) => {
        const res = await bridge.claude.callTool('card', {
          thread_id: 'general',
          kind: 'message',
          title: 'Send it',
          primary_label: 'Send',
          kill_label: 'Kill draft',
          risk: 'low',
          origin: 'chat',
          destination: [{ label: 'To', value: 'someone@example.com' }],
        })
        expect(res.isError).toBeFalsy()
        const created = await app.expectFrame('card.create')
        await app.resolveCard(created.card, action, created.card.payload_hash)
        const done = await app.expectFrame('card.update', (f) => f.card_id === created.card.id && f.state === 'done')
        expect(done.resolution?.action).toBe(action)
        expect(done.result).toBeUndefined()
        const states = app.rec.frames
          .filter((r) => r.direction === 'in' && r.raw.type === 'card.update' && r.raw.card_id === created.card.id)
          .map((r) => r.raw.state)
        expect(states).toEqual(['resolved', 'done'])
      },
    )
  })
}
