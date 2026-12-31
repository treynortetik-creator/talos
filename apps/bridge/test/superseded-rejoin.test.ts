// A bridge that another bridge replaced (close 4409) is not lost for good: once the other one is gone it takes its place again.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { WS_CLOSE } from '@talos-app/protocol'
import { FakeBridge, fakeClock, t } from '@talos-app/testkit'
import { backoffMs } from '../src/relay-client.ts'
import { readStatusFile } from '../src/status-file.ts'
import { advanceSteps, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(40_000))

let h: Harness
let other: FakeBridge | undefined
afterEach(async () => {
  await other?.close().catch(() => {})
  other = undefined
  await h?.stop()
})

const random = () => 0.5
async function replaceBridge() {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({ clock, bridge: { random } })
  other = await new FakeBridge({ relayWs: h.relay.wsBase, key: h.relay.bridgeKey, clientName: 'other-mac' }).connect()
  const client = h.bridge.client!
  const refused = () =>
    waitFor(() => client['timer'] !== null && client.lastCloseCode === WS_CLOSE.SUPERSEDED, 4000, 'standby retry', 1)
  await refused()
  expect(client.connected).toBe(false)
  return { clock, client, refused, live: other }
}

describe('a bridge replaced by another one', () => {
  test('connects again once the other bridge has gone', async () => {
    const { clock, client, live } = await replaceBridge()
    await h.waitNotes(1)
    expect(h.notes[0]?.content).toContain('Another bridge connected')
    // while another bridge owns the key, nothing that needs the live session is offered: no tool prompts, no live-only tools
    expect(h.bridge.ctx.superseded).toBe(true)
    const refused = await h.bridge.callTool('talos_mod_hello', {})
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toContain('needs a live session')

    await live.close() // the other bridge exits
    await waitFor(() => !h.relay.bridgeConnected, 4000, 'the relay to see the other bridge go')
    const first = backoffMs(0, random)
    clock.advance(first)
    await waitFor(() => client.connected, 4000, 'standby to take the empty slot')
    await advanceSteps(clock, 10 * 60_000 - first, 30_000, client)
    expect(h.relay.bridgeConnected).toBe(true)

    // it is live again, not a half-restored process: an owner message reaches the agent and a reply goes out
    const before = h.notes.length
    const sent = await h.app.sendMessage('general', 'are you back')
    await h.waitNotes(before + 1)
    expect(h.notes.at(-1)?.content).toContain('are you back')
    expect(sent.id).toBeTruthy()
    expect(h.bridge.live).toBe(true)
    expect(h.bridge.ctx.superseded).toBe(false)
    // what the pause stopped runs again: the agent is told, the status file says live, the problem filer is back
    expect(h.notes.some((n) => n.content.includes('connected to the app again'))).toBe(true)
    await waitFor(
      () => readStatusFile(join(h.home, 'status.json'))?.mode === 'live',
      4000,
      'status.json to say live again',
    )
    expect((h.bridge.ctx.problems as unknown as { timer: unknown }).timer).not.toBeNull()
  })
})

describe('two live bridges with one key', () => {
  test('the replaced one keeps asking but never takes the slot back, so the two never trade it', async () => {
    const { clock, refused, live } = await replaceBridge()
    const end = clock.now() + 30 * 60_000
    let tries = 0
    while (clock.now() + backoffMs(tries, random) <= end) {
      clock.advance(backoffMs(tries++, random))
      await refused() // the dial cleared its timer; only a new refusal arms the next one
    }
    clock.advance(end - clock.now())
    const asks = h.relay.frames.filter(
      ({ direction, frame }) =>
        direction === 'from_bridge' && frame.type === 'hello' && frame.role === 'bridge' && frame.standby,
    )
    expect(asks.length).toBeGreaterThan(2)
    expect(asks).toHaveLength(tries)
    expect(live.connected).toBe(true)
    expect(live.closeCode).toBeNull()
    expect(h.relay.bridgeConnected).toBe(true)
    expect(h.bridge.client?.connected).toBe(false)
    // replies from the replaced one still go out over signed HTTP
    const res = await h.bridge.callTool('reply', { thread_id: 'general', text: 'still here' })
    expect(res.isError).toBeFalsy()
    expect(h.relay.http.some((r) => r.path === '/bridge/post' && r.status === 200)).toBe(true)
  }, 30_000)
})
