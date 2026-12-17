// #1809: when Main answers an owner message with nothing but a proposal card (schedule_propose, config_propose,
// permission_mode), the message must still go Delivered -> Seen and leave the saved pending list. Before the fix those
// tools never touched the thread: the relay's queued timer put up "Busy with another task", and after a bridge restart the
// message was reported as "may not have been answered".
import { afterEach, describe, expect, test } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { PERMISSION_MODE_TEXT } from '../src/permission-mode.ts'
import { noteOutsideText } from '../src/trust.ts'
import { type Harness, startHarness } from './helpers.ts'
import { longTimeouts, type SchedHarness, startSched } from './schedules/harness.ts'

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

describe('a proposal card alone answers the owner message', () => {
  test('schedule_propose marks the message seen and leaves nothing pending', async () => {
    const s: SchedHarness = await startSched()
    h = s
    const id = await ownerAsks(s, 'propose a job named Test Job at 9 AM')
    const r = await s.bridge.callTool('schedule_propose', {
      op: 'create',
      thread_id: 'general',
      reason: 'The owner asked.',
      name: 'Test Job',
      id: 'test-job',
      when: { type: 'weekdays', time: '09:00' },
      prompt: 'Run echo hi.\n',
    })
    expect(r.isError, r.content[0]?.text).toBeFalsy()
    await expectAnswered(s, id)
  })

  test('config_propose marks the message seen and leaves nothing pending', async () => {
    h = await startHarness({
      relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
      config: (c) => ({ ...c, settings_lock: true }),
    })
    const id = await ownerAsks(h, 'change my timezone to Paris')
    const r = await h.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'you asked',
      changes: [{ path: 'timezone', value: 'Europe/Paris' }],
    })
    expect(r.isError, r.content[0]?.text).toBeFalsy()
    await expectAnswered(h, id)
  })
})

describe('permission_mode answers the owner message too', () => {
  test('a mode change in the thread marks the message seen and leaves nothing pending', async () => {
    h = await startHarness()
    h.bridge.ctx.env.mainSdk = true
    const id = await ownerAsks(h, 'ask me before you run things')
    const r = await h.bridge.callTool('permission_mode', { mode: 'ask', thread_id: 'general', why: 'you asked' })
    expect(r.isError, r.content[0]?.text).toBeFalsy()
    expect(r.content[0]?.text ?? '').not.toMatch(/Unknown thread|thread_id is required/)
    await expectAnswered(h, id)
  })
})

// The follow-up fixes for the review of the first change: the consent card settles, a failing settle never turns an accepted
// action into a tool error, a refusal settles nothing, and the snapshot is taken before the await.
const failSettleWrite = (x: Harness) => {
  const store = x.bridge.ctx.store
  const real = store.kvSet.bind(store)
  store.kvSet = (key: string, value: string) => {
    if (key === 'unanswered_v1') throw new Error('database is locked')
    return real(key, value)
  }
}
const scheduleArgs = {
  op: 'create',
  thread_id: 'general',
  reason: 'The owner asked.',
  name: 'Test Job',
  id: 'test-job',
  when: { type: 'weekdays', time: '09:00' },
  prompt: 'Run echo hi.\n',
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

  test('a posted card answers the owner message', async () => {
    const id = await startConsent()
    const x = h as Harness
    const r = await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(r.content[0]?.text).toBe(PERMISSION_MODE_TEXT.asked('auto'))
    expect(x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')).toHaveLength(1)
    await expectAnswered(x, id)
  })

  test('a card already pending also answers the new owner message', async () => {
    const id = await startConsent()
    const x = h as Harness
    await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    await expectAnswered(x, id)
    const id2 = await ownerAsks(x, 'did you do it')
    noteOutsideText(x.bridge.ctx, { meta: { thread_id: 'general', trust: 'external' } })
    const r = await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(r.content[0]?.text).toBe(PERMISSION_MODE_TEXT.asked('auto'))
    await expectAnswered(x, id2)
  })

  test('nothing posted (the relay is too old for cards) settles nothing', async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1'] } })
    h.bridge.ctx.env.mainSdk = true
    const id = await ownerAsks(h, 'switch to auto')
    noteOutsideText(h.bridge.ctx, { meta: { thread_id: 'general', trust: 'external' } })
    const r = await h.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(r.content[0]?.text).toContain(PERMISSION_MODE_TEXT.relayOld)
    expect(Object.keys(pending(h))).toContain(id)
  })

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

  test('a failed send whose clean-up also fails leaves no unsent pending card; the retry posts a real one', async () => {
    const id = await startConsent()
    const x = h as Harness
    const transport = x.bridge.ctx.transport
    const realSend = transport.sendDurable.bind(transport)
    const ledger = x.bridge.ctx.ledger
    const realExpire = ledger.expire.bind(ledger)
    let failOnce = true
    transport.sendDurable = (async (frame: Parameters<typeof realSend>[0]) => {
      if (failOnce) {
        failOnce = false
        ledger.expire = () => {
          ledger.expire = realExpire
          throw new Error('database is locked')
        }
        throw new Error('database is locked')
      }
      return realSend(frame)
    }) as typeof transport.sendDurable
    await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(Object.keys(pending(x))).toContain(id)
    const r2 = await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(r2.content[0]?.text).toBe(PERMISSION_MODE_TEXT.asked('auto'))
    expect(x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')).toHaveLength(1)
    await expectAnswered(x, id)
  })

  test('a message that arrives while the card is being posted stays unanswered', async () => {
    const id = await startConsent()
    const x = h as Harness
    const consent = x.bridge.ctx.permissionModeConsent as NonNullable<typeof x.bridge.ctx.permissionModeConsent>
    const realAsk = consent.ask.bind(consent)
    let late = ''
    consent.ask = async (mode, threadId) => {
      late = (await x.app.sendMessage('general', 'and one more thing')).client_msg_id as string
      await x.relay.expectFrame('receipt', (f) => f.message_id === late && f.state === 'delivered', {
        direction: 'from_bridge',
      })
      return realAsk(mode, threadId)
    }
    await x.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(Object.keys(pending(x))).toEqual([late])
    expect(Object.keys(pending(x))).not.toContain(id)
  })
})

describe('a failing settle does not fail the accepted action', () => {
  test('schedule_propose', async () => {
    const s = await startSched()
    h = s
    await ownerAsks(s, 'propose a job')
    failSettleWrite(s)
    const r = await s.bridge.callTool('schedule_propose', scheduleArgs)
    expect(r.isError, r.content[0]?.text).toBeFalsy()
  })

  test('config_propose', async () => {
    h = await startConfig()
    await ownerAsks(h, 'change my timezone')
    failSettleWrite(h)
    const r = await h.bridge.callTool('config_propose', configArgs)
    expect(r.isError, r.content[0]?.text).toBeFalsy()
  })

  test('permission_mode, written straight away', async () => {
    h = await startHarness()
    h.bridge.ctx.env.mainSdk = true
    await ownerAsks(h, 'ask me before you run things')
    failSettleWrite(h)
    const r = await h.bridge.callTool('permission_mode', { mode: 'ask', thread_id: 'general' })
    expect(r.isError, r.content[0]?.text).toBeFalsy()
  })

  test('permission_mode, consent card', async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] } })
    h.bridge.ctx.env.mainSdk = true
    await ownerAsks(h, 'switch to auto')
    noteOutsideText(h.bridge.ctx, { meta: { thread_id: 'general', trust: 'external' } })
    failSettleWrite(h)
    const r = await h.bridge.callTool('permission_mode', { mode: 'auto', thread_id: 'general' })
    expect(r.content[0]?.text).toBe(PERMISSION_MODE_TEXT.asked('auto'))
  })
})

describe('a refused proposal settles nothing', () => {
  test('config_propose with an unknown setting', async () => {
    h = await startConfig()
    const id = await ownerAsks(h, 'change a thing')
    const r = await h.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'you asked',
      changes: [{ path: 'no.such.setting', value: 1 }],
    })
    expect(r.isError).toBe(true)
    expect(Object.keys(pending(h))).toEqual([id])
  })

  test('schedule_propose with a bad schedule', async () => {
    const s = await startSched()
    h = s
    const id = await ownerAsks(s, 'propose a job')
    const r = await s.bridge.callTool('schedule_propose', { ...scheduleArgs, when: { type: 'nonsense' } })
    expect(r.isError).toBe(true)
    expect(Object.keys(pending(s))).toEqual([id])
  })

  test('permission_mode while settings are locked', async () => {
    h = await startConfig()
    h.bridge.ctx.env.mainSdk = true
    const id = await ownerAsks(h, 'ask me')
    const r = await h.bridge.callTool('permission_mode', { mode: 'ask', thread_id: 'general' })
    expect(r.isError).toBe(true)
    expect(Object.keys(pending(h))).toEqual([id])
  })
})

describe('the snapshot is taken before the await', () => {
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
})
