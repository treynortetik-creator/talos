import { expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { HARNESS_START_MS, startHarness } from './helpers.ts'

test(
  'profiles the first signed chat on a fresh bridge home',
  async () => {
    const start = performance.now()
    let opened = start
    const h = await startHarness({
      bridge: { inbound: {} }, // Use the production replay timers.
      stage(name) {
        if (name === 'app connected') opened = performance.now()
      },
    })
    try {
      const onboarded = performance.now() // The harness pinned the device and observed config.sync acknowledged.
      const delivered = Promise.withResolvers<void>()
      h.bridge.setEmit(async (note) => {
        if (note.content.includes('Hello from the owner')) delivered.resolve()
      })
      await h.app.sendMessage('general', 'Hello from the owner')
      const sent = performance.now()
      // A one-token agent stub: drive the real reply tool and observe its text at the app socket.
      await delivered.promise
      const received = performance.now()
      const reply = await h.bridge.callTool('reply', { thread_id: 'general', text: 'Hi' })
      expect(reply.isError).toBeFalsy()
      await h.app.expectFrame('reply', (f) => f.message.thread_id === 'general' && f.message.text === 'Hi')
      const shown = performance.now()
      console.log(
        `first-chat ms: app open ${(opened - start).toFixed(1)}, onboarding done ${(onboarded - opened).toFixed(1)}, ` +
          `first message sent ${(sent - onboarded).toFixed(1)}, first token shown ${(shown - sent).toFixed(1)} ` +
          `(agent delivery ${(received - sent).toFixed(1)}), total ${(shown - start).toFixed(1)}`,
      )
    } finally {
      await h.stop()
    }
  },
  HARNESS_START_MS + 30_000,
)

test(
  'an empty relay delivers the first message before the replay clock advances',
  async () => {
    const clock = fakeClock(new Date().toISOString())
    const h = await startHarness({ clock, bridge: { inbound: {} } })
    try {
      const sent = await h.app.sendMessage('general', 'First chat')
      await h.relay.expectFrame('ack', (ack) => ack.ref === sent.id && ack.stage === 'delivered', {
        direction: 'from_bridge',
      })
      await h.bridge.inbound?.idle()
      expect(h.notes.filter((note) => note.content.includes('First chat'))).toHaveLength(1)
    } finally {
      await h.stop()
    }
  },
  HARNESS_START_MS + 30_000,
)
