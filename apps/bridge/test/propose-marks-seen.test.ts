import { afterEach, describe, expect, test } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { PERMISSION_MODE_TEXT } from '../src/permission-mode.ts'
import { noteOutsideText } from '../src/trust.ts'
import { type Harness, startHarness } from './helpers.ts'
import { longTimeouts } from './schedules/harness.ts'

longTimeouts()

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const pending = (x: Harness) => JSON.parse(x.bridge.ctx.store.kvGet('unanswered_v1') ?? '{}') as Record<string, unknown>
const seenReceipts = (x: Harness, id: string) =>
  x.relay.frames.filter(
    (r) =>
      r.direction === 'from_bridge' && r.raw.type === 'receipt' && r.raw.message_id === id && r.raw.state === 'seen',
  )

async function ownerAsks(x: Harness, text: string) {
  const sent = await x.app.sendMessage('general', text)
  await x.waitNotes(1)
  await x.relay.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'delivered', {
    direction: 'from_bridge',
  })
  expect(Object.keys(pending(x)).length).toBeGreaterThan(0)
  return sent.client_msg_id as string
}

async function expectAnswered(x: Harness, id: string) {
  await x.relay.expectFrame('receipt', (f) => f.message_id === id && f.state === 'seen', { direction: 'from_bridge' })
  expect(seenReceipts(x, id)).toHaveLength(1)
  expect(pending(x)).toEqual({})
}

const configArgs = {
  thread_id: 'general',
  reason: 'you asked',
  changes: [{ path: 'timezone', value: 'Europe/Paris' }],
}
const startConfig = () =>
  startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: (c) => ({ ...c, settings_lock: true }),
  })

describe('permission_mode consent card', () => {
  async function startConsent() {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] } })
    h.bridge.ctx.env.mainSdk = true
    const id = await ownerAsks(h, 'switch to auto')
    // outside text after the owner spoke: auto now needs a card
    noteOutsideText(h.bridge.ctx, { meta: { thread_id: 'general', trust: 'external' } })
    return id
  }

  // A write that fails while the card is being made must not leave a pending card the owner never saw: a later call would
  // answer "asked" for it, and settle the owner's message on it.
  for (const failing of ['pmc-made', 'pmc:auto']) {
    test(`a failed ${failing} write leaves no unsent pending card; the retry posts a real one`, async () => {
      const id = await startConsent()
      const x = h as Harness
      const store = x.bridge.ctx.store
      const real = store.kvSet.bind(store)
      let failOnce = true
      store.kvSet = (key: string, value: string) => {
        if (key === failing && failOnce) {
          failOnce = false
          throw new Error('database is locked')
        }
        return real(key, value)
      }
      const r1 = await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
      expect(r1.content[0]?.text).not.toBe(PERMISSION_MODE_TEXT.asked('auto'))
      expect(Object.keys(pending(x))).toContain(id)
      const r2 = await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
      expect(r2.content[0]?.text).toBe(PERMISSION_MODE_TEXT.asked('auto'))
      expect(x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')).toHaveLength(
        1,
      )
      expect(x.bridge.ctx.ledger.list('pending')).toHaveLength(1)
      await expectAnswered(x, id)
    })
  }
})

test('config_propose: a message that arrives during the proposal stays unanswered', async () => {
  h = await startConfig()
  const x = h
  const first = await ownerAsks(x, 'change my timezone')
  const props = x.bridge.ctx.configProposals as NonNullable<typeof x.bridge.ctx.configProposals>
  const realPropose = props.propose.bind(props)
  let late = ''
  props.propose = async (a) => {
    late = (await x.app.sendMessage('general', 'and also this')).client_msg_id as string
    await x.relay.expectFrame('receipt', (f) => f.message_id === late && f.state === 'delivered', {
      direction: 'from_bridge',
    })
    return realPropose(a)
  }
  const r = await x.bridge.callTool('config_propose', configArgs)
  expect(r.isError, r.content[0]?.text).toBeFalsy()
  expect(Object.keys(pending(x))).toEqual([late])
  expect(Object.keys(pending(x))).not.toContain(first)
})
