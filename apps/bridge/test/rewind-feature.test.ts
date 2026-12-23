// #1427: only the relay said chat-rewind/1, so the app offered "Rewind chat" to a Mac whose bridge refuses the action. The bridge that runs it
// (router/controls.ts) now says so in its own `workers.status`, on every connection. Real bridge over the FakeRelay.
import { afterEach, expect, test } from 'bun:test'
import { WorkersStatus } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness, waitFor } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

test(
  'workers.status says this bridge can rewind, and the wire schema keeps it',
  async () => {
    h = await startHarness({ relay: { relayFeatures: ['thread-sessions/1'] } })
    const hh = h
    const statuses = () =>
      hh.relay.frames
        .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'workers.status')
        .map((f) => (f.frame as unknown as { status: Record<string, unknown> }).status)
    hh.bridge.optionCTick()
    await waitFor(() => statuses().length > 0)
    expect(statuses().at(-1)?.rewind).toBe(true)
    expect(WorkersStatus.parse(statuses().at(-1)).rewind).toBe(true)
  },
  t(20_000),
)
