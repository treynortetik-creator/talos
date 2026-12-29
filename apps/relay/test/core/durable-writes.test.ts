// A failed database write must leave nothing behind: no seen id, no event, no card change. The owner's retry (or the
// agent's resend) then runs as a first attempt. Failures are injected inside SQLite with a trigger, so the real
// statements fail the way a full disk or a locked file would.
import { bindingFrom, payloadHash } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

/** Makes every insert into `table` fail until the returned function is called. */
function failInserts(r: TestRelay, table: string, when = '1') {
  const name = `fail_${table}`
  r.runtime.store.db.exec(
    `create trigger ${name} before insert on ${table} when ${when} begin select raise(abort, 'disk full'); end`,
  )
  return () => r.runtime.store.db.exec(`drop trigger ${name}`)
}

const eventCount = (r: TestRelay) =>
  (r.runtime.store.db.prepare('select count(*) n from core_events').get() as { n: number }).n

const acksFor = (app: { rec: { frames: Array<{ frame: { type: string; ref?: string } }> } }, ref: string) =>
  app.rec.frames.filter((r) => r.frame.type === 'ack' && r.frame.ref === ref)

describe('owner frames are acked only after the durable write', () => {
  it('a failed outbox write gives a retryable error for that frame, and the retry is not a duplicate', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await silentBridge(relay, relay.bridgeKey)
    const before = eventCount(relay)
    const heal = failInserts(relay, 'core_outbox')

    const sent = await app.sendMessage('general', 'please do the thing')
    const err = await app.expectFrame('error', (f) => f.ref === sent.id)
    expect(err.code).toBe('internal')
    expect(acksFor(app, sent.id)).toHaveLength(0)
    expect(relay.runtime.store.seen(`of:${sent.id}`)).toBeUndefined()
    expect(relay.runtime.store.seen(`cm:${sent.client_msg_id}`)).toBeUndefined()
    expect(eventCount(relay)).toBe(before)
    expect(app.rec.of('message.stored', 'in')).toHaveLength(0)
    await bridge.sync()
    expect(bridge.count('message', sent.id)).toBe(0)

    heal()
    app.sendRaw(app.sentBytes[app.sentBytes.length - 1] as string) // the app's retry: the same signed bytes
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    await bridge.reaches('message', sent.id, 1)
    expect(bridge.count('message', sent.id)).toBe(1)
    expect(relay.runtime.store.outboxRow(sent.id)).toBeDefined()
    expect(app.rec.of('message.stored', 'in')).toHaveLength(1)
    await bridge.close()
  })

  it('a card.resolve whose write fails leaves the card pending, and the retry reaches the Mac once', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
      .connect()
    const card = bridge.createCard({ thread_id: 'general', title: 'Ship it' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const hash = payloadHash(bindingFrom(card))
    const heal = failInserts(relay, 'core_outbox')

    const first = await app.resolveCard(card, 'primary', hash)
    const err = await app.expectFrame('error', (f) => f.ref === first.id)
    expect(err.code).toBe('internal')
    expect(relay.runtime.store.getCard(card.id)?.state).toBe('pending')
    expect(relay.runtime.store.seen(`of:${first.id}`)).toBeUndefined()
    expect(acksFor(app, first.id)).toHaveLength(0)

    heal()
    app.sendRaw(app.sentBytes[app.sentBytes.length - 1] as string)
    await app.expectFrame('ack', (f) => f.ref === first.id)
    await bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
    expect(relay.runtime.store.getCard(card.id)?.state).toBe('resolved')
    expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(1)
  })
})

const stateOf = (r: TestRelay, id: string) =>
  (r.runtime.store.db.prepare('select state from hooks_events where event_id = ?').get(id) as { state: string }).state

it('a failed inbox write gives a retryable error, leaves no seen id, and the retry applies once', async () => {
  relay = await startTestRelay()
  const app = await kit(relay).connectedApp()
  relay.seedInboxItem('ev1')
  relay.runtime.store.db.exec(
    "create trigger fail_inbox before update on hooks_events begin select raise(abort, 'disk full'); end",
  )
  const sent = app.send({ type: 'inbox.update', event_id: 'ev1', state: 'done' })
  const err = await app.expectFrame('error', (f) => f.ref === sent.id)
  expect(err.code).toBe('internal')
  expect(acksFor(app, sent.id)).toHaveLength(0)
  expect(relay.runtime.store.seen(`of:${sent.id}`)).toBeUndefined()
  expect(stateOf(relay, 'ev1')).toBe('new')

  relay.runtime.store.db.exec('drop trigger fail_inbox')
  app.sendRaw(app.sentBytes[app.sentBytes.length - 1] as string)
  await app.expectFrame('ack', (f) => f.ref === sent.id)
  expect(stateOf(relay, 'ev1')).toBe('done')
})
