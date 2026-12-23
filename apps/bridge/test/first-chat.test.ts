import { expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { HARNESS_START_MS, startHarness } from './helpers.ts'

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
