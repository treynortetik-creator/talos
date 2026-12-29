import { afterEach, describe, expect, test } from 'bun:test'
import type { CardT } from '@talos-app/protocol'
import { draft, longTimeouts, MON_0700_EDT, readSidecar, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

describe('switching memory on', () => {
  test('the agent cannot switch it on alone: schedule_propose only makes a high-risk card, and nothing changes until the owner approves it', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [draft()] })
    await h.app.sendMessage('inbox', 'let the digest remember')
    await h.waitNotes(1)
    const res = await h.bridge.callTool('schedule_propose', {
      op: 'update',
      id: 'daily-digest',
      thread_id: 'inbox',
      reason: 'The owner asked.',
      memory: true,
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const id = /card (c_[0-9A-HJKMNP-TV-Z]{26}) pending/.exec(res.content[0]?.text ?? '')?.[1]
    const cc = await h.app.expectFrame('card.create', (c) => c.card.id === id, { direction: 'in' })
    expect((cc.card as CardT).risk).toBe('high')
    expect((readSidecar(h) as { jobs?: Record<string, unknown> } | undefined)?.jobs?.['daily-digest']).toBeUndefined()
  })
})
