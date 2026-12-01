// A message's `choices` (the tap-to-answer buttons) pass through the relay: live to the app, and again from the stored history when the
// app reconnects. The relay carries the message as it came; the app's schema decides what it can read.
import { Message, newId, newUlid } from '@talos-app/protocol'
import { fakeClock, mkFrame, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const reply = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'reply' as const,
  message: {
    id: newId('m'),
    thread_id: 'general',
    author: 'agent' as const,
    kind: 'text' as const,
    text,
    format: 'plain' as const,
    attachments: [],
    via: 'app' as const,
    created_at: '2026-11-30T15:00:00.000Z',
    ...extra,
  },
})

describe('message choices through the relay', () => {
  it('reach a connected app, live', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-11-30T15:00:00.000Z') })
    const k = kit(relay)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    bridge.send(reply('Shall I book it?', { choices: ['Yes', 'No'] }))
    const live = await app.expectFrame('reply', (f) => f.message.text === 'Shall I book it?')
    expect(Message.parse(live.message).choices).toEqual(['Yes', 'No'])
  })

  it('are kept in the relay store and come back on the history page', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-11-30T15:00:00.000Z') })
    const k = kit(relay)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    bridge.send(reply('Earlier line.'))
    const sent = reply('Shall I book it?', { choices: ['Yes', 'No'] })
    bridge.send(sent)
    // two stored rows and a page of one: the relay answers from its own store, without asking the Mac
    await bridge.expectFrame('ack', (f) => f.seq === 2, { direction: 'in' })
    const req = await app.sign({
      ...mkFrame('history.request'),
      request_id: newUlid(),
      thread_id: 'general',
      limit: 1,
    })
    app.send(req)
    const page = await app.expectFrame('history.page', (f) => f.request_id === req.request_id)
    const shown = page.messages.find((m) => m.id === sent.message.id)
    expect(shown?.choices).toEqual(['Yes', 'No'])
    expect(shown?.seq).toBe(2)
  })
})
