// An older relay refuses a card kind it has never heard of with error{bad_frame, "invalid card.create frame at card.kind"}.
// The agent is told the relay needs an update; any other refusal keeps its own words.
import { afterEach, describe, expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

const cardArgs = {
  thread_id: 'general',
  kind: 'generic',
  title: 'Refused',
  primary_label: 'Go',
  kill_label: 'Kill it',
  risk: 'low',
  origin: 'chat',
}

async function refusedWith(message: string) {
  // The clock is never advanced, so the tool can only fail because the relay's error{ref} reached it.
  h = await startHarness({
    clock: fakeClock(),
    relay: { rejectBridgeFrame: (f) => (f.type === 'card.create' ? { code: 'bad_frame', message } : undefined) },
  })
  return h.bridge.callTool('card', cardArgs)
}

describe('a card the relay refuses for its kind', () => {
  test('tells the agent the relay does not know the kind and needs an update', async () => {
    const res = await refusedWith('invalid card.create frame at card.kind')
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('bad_frame')
    expect(res.content[0]?.text).toContain('relay does not know the card kind "generic"')
    expect(res.content[0]?.text).toContain('Update the relay')
    expect(h.bridge.ctx.store.outboxCount()).toBe(0)
  })
})
