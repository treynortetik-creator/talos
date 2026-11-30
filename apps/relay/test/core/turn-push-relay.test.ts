// A dedicated thread's one push at the end of its agent's turn (protocol turn-push.ts) through the real relay: the bridge sends the turn's
// replies with `push: false`, then one `turn.push`. The relay pushes it as a reply (outcome words, thread alerts), dedupes a resend by its frame id,
// keeps nothing of it for the apps, and lists turn-push/1 in its `ready` only to a bridge whose hello listed it.
import {
  ASK_TABS_FEATURE,
  FEATURES_MAX_V1,
  GENERIC_SELECT_FEATURE,
  newId,
  TURN_PUSH_FEATURE,
} from '@talos-app/protocol'
import { type FakeBridge, fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit, sub } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const bodies = (r: TestRelay) => r.transport.sent.map((s) => s.payload.notification.body)

async function setup(features: string[] = [TURN_PUSH_FEATURE]) {
  relay = await startTestRelay({ clock: fakeClock('2031-03-10T12:00:00.000Z') })
  relay.runtime.store.putSub(sub())
  const bridge = await kit(relay).bridge({ autoReply: false, features }).connect()
  return { r: relay, bridge }
}

const readyOf = async (b: FakeBridge) =>
  (await b.expectFrame('ready', () => true, { direction: 'in' })) as unknown as { features: string[] }

const turnPush = (over: Record<string, unknown> = {}) => ({
  type: 'turn.push',
  thread_id: 'general',
  text: 'The report is ready.\nThree parts.',
  outcome: 'done',
  ...over,
})

describe('turn.push through the relay', () => {
  it('a bridge whose hello lists turn-push/1 is told the relay takes it; one that does not gets the list it always got', async () => {
    const { bridge } = await setup()
    expect((await readyOf(bridge)).features).toContain(TURN_PUSH_FEATURE)
    await bridge.close()
    const old = await kit(relay as TestRelay)
      .bridge({ autoReply: false, features: ['schedules/1'] })
      .connect()
    const f = (await readyOf(old)).features
    expect(f).not.toContain(TURN_PUSH_FEATURE)
    expect(f.length).toBeLessThanOrEqual(FEATURES_MAX_V1) // an older bridge refuses a longer `ready`
  })

  it('replies marked push:false push nothing but still count unread; the turn.push is ONE reply push with the outcome word, acked', async () => {
    const { r, bridge } = await setup()
    const a = bridge.reply('general', 'First part.', { push: false })
    const b = bridge.reply('general', 'The report is ready.', { push: false })
    await bridge.expectFrame('ack', (x) => x.ref === a.id, { direction: 'in' })
    await bridge.expectFrame('ack', (x) => x.ref === b.id, { direction: 'in' })
    expect(r.runtime.store.unreadByThread().general).toBe(2) // unread as any reply (a silent one would not count)
    expect(r.transport.sent).toEqual([])
    const f = bridge.send(turnPush())
    await bridge.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    await waitFor(() => r.transport.sent.length > 0, 3000, 'the turn push')
    await sleep(t(150)) // timing-ok: negative window: no second push
    expect(bodies(r)).toEqual(['Done: The report is ready.']) // the outcome word, then the text's first line (web_message_text on)
  })

  it('a resent turn.push (the same frame id) is acked again and pushes nothing more', async () => {
    const { r, bridge } = await setup()
    const f = bridge.send(turnPush({ outcome: 'needs_you' }))
    await bridge.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    await waitFor(() => r.transport.sent.length === 1, 3000, 'the turn push')
    const since = bridge.rec.length
    bridge.send({ ...f })
    await bridge.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in', since })
    await sleep(t(150)) // timing-ok: negative window: no second push
    expect(bodies(r)).toEqual(['Needs you: The report is ready.'])
  })

  it("an outcome this relay does not know, or none, is exactly a plain reply's push, never a refusal", async () => {
    const { r, bridge } = await setup()
    bridge.reply('general', turnPush().text)
    await waitFor(() => r.transport.sent.length === 1, 3000, 'the plain reply push')
    const a = bridge.send(turnPush({ outcome: 'later' }))
    const b = bridge.send(turnPush({ outcome: undefined }))
    await bridge.expectFrame('ack', (x) => x.ref === a.id, { direction: 'in' })
    await bridge.expectFrame('ack', (x) => x.ref === b.id, { direction: 'in' })
    await waitFor(() => r.transport.sent.length === 3, 3000, 'both pushes')
    const [plain, ...turn] = r.transport.sent.map((x) => x.payload)
    expect(turn).toEqual([plain, plain])
  })

  it('keeps nothing for the apps: an app that catches up from 0 is sent no turn.push', async () => {
    const { r, bridge } = await setup()
    const before = r.runtime.store.maxSeq()
    const f = bridge.send(turnPush())
    await bridge.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    expect(r.runtime.store.maxSeq()).toBe(before) // no event stored
    const app = await kit(r).connectedApp({ visible: false, lastSeq: 0 })
    await sleep(t(300)) // timing-ok: negative window: nothing to catch up on
    expect(JSON.stringify(app.rec.frames.map((x) => x.raw))).not.toContain('turn.push')
  })

  it("a thread whose alerts are off gets no turn push: it is a reply's push in every way", async () => {
    const { r, bridge } = await setup()
    bridge.send({
      type: 'config.sync',
      rev: 1,
      config: {
        ...DEFAULT_AGENT_CONFIG,
        rev: 1,
        threads: DEFAULT_AGENT_CONFIG.threads.map((x) => (x.id === 'general' ? { ...x, notify: 'off' } : x)),
      },
    })
    await waitFor(() => r.runtime.hub.agentConfig()?.rev === 1, 3000, 'config stored')
    const f = bridge.send(turnPush())
    await bridge.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    await sleep(t(150)) // timing-ok: negative window: no push
    expect(r.transport.sent).toEqual([])
  })

  it('what an older relay does with it: an unknown frame type is answered with a bad_frame error for its id, and the socket stays up', async () => {
    const { bridge } = await setup()
    const f = bridge.send({ type: 'turn.push.v9', thread_id: 'general', text: 'x' })
    const err = await bridge.expectFrame('error', (e) => e.ref === f.id, { direction: 'in' })
    expect(err.code).toBe('bad_frame')
    expect(bridge.connected).toBe(true)
  })
})

describe('a card of several questions through the relay', () => {
  it('only a bridge whose hello lists ask-tabs/1 is told the relay takes it, and past the cap', async () => {
    const { bridge } = await setup([ASK_TABS_FEATURE, TURN_PUSH_FEATURE])
    const features = (await readyOf(bridge)).features
    expect(features).toContain(ASK_TABS_FEATURE)
    await bridge.close()
    const old = await kit(relay as TestRelay)
      .bridge({ autoReply: false, features: [TURN_PUSH_FEATURE] })
      .connect()
    expect((await readyOf(old)).features).not.toContain(ASK_TABS_FEATURE)
  })
})

describe('a generic menu card through the relay', () => {
  it('only a bridge whose hello lists generic-select/1 is told the relay takes it, and past the cap', async () => {
    const { bridge } = await setup([GENERIC_SELECT_FEATURE, ASK_TABS_FEATURE])
    const features = (await readyOf(bridge)).features
    expect(features).toContain(GENERIC_SELECT_FEATURE)
    await bridge.close()
    const old = await kit(relay as TestRelay)
      .bridge({ autoReply: false, features: [ASK_TABS_FEATURE] })
      .connect()
    expect((await readyOf(old)).features).not.toContain(GENERIC_SELECT_FEATURE)
  })
})
