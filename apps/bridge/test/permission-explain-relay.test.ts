import { afterEach, describe, expect, test } from 'bun:test'
import type { CardT } from '@talos-app/protocol'
import { permissionFixture } from '@talos-app/testkit'
import type { Explainer, ExplainOutcome } from '../src/permission/explainer.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function start(explainer?: Explainer, opts: Parameters<typeof startHarness>[0] = {}) {
  h = await startHarness(opts)
  h.bridge.ctx.config.config.permission_relay = true
  h.bridge.setClientVersion(() => '2.1.312')
  h.bridge.ctx.permission.setHookTimings({ graceMs: 20 })
  if (explainer) h.bridge.ctx.permission.setExplainer(explainer)
  return h
}

const created = async (x: Harness, id: string): Promise<CardT> =>
  (
    await x.relay.expectFrame('card.create', (f) => (f.card.payload as { request_id?: string })?.request_id === id, {
      direction: 'from_bridge',
    })
  ).card
const explainUpdates = (x: Harness, cardId: string) =>
  x.relay.frames.filter(
    (f) =>
      f.direction === 'from_bridge' &&
      f.frame.type === 'card.update' &&
      f.frame.card_id === cardId &&
      (f.frame as { explain?: unknown }).explain !== undefined,
  )

describe('the channel relay path', () => {
  test('the answer does not wait: Deny before the explanation lands works, and the late explanation is dropped', async () => {
    let release: (o: ExplainOutcome) => void = () => {}
    const gate = new Promise<ExplainOutcome>((r) => {
      release = r
    })
    const x = await start({ explain: () => gate })
    const fx = permissionFixture('plain_bash').params
    await x.bridge.ctx.permission.onRequest(fx)
    const card = await created(x, fx.request_id)
    let verdict: unknown
    x.bridge.setPermissionSender(async (v) => {
      verdict = v
    })
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    await eventually(() => expect(verdict).toEqual({ request_id: fx.request_id, behavior: 'deny' }))
    release({ ok: true, tag: 'Reads files', mismatch: false, sentence: 'Lists files.' })
    await sleep(250)
    expect(explainUpdates(x, card.id)).toHaveLength(0)
  })
})
