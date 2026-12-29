// HB1 on the bridge: what the real bridge does with the answers Chronos 0.4 really prints (times + meta). The Chronos
// side is a REPLAY of recorded CLI output (replay-box.ts, fixtures in packages/testkit/fixtures/chronos-0.4/); the bridge,
// the relay and the app frames are the real ones. Item numbers are HB1-TALOS-TOLERATES.md's.
import { afterEach, describe, expect, test } from 'bun:test'
import { SCHEDULES_FEATURE, SCHEDULES_FEATURE_V2 } from '@talos-app/protocol'
import { longTimeouts, type SchedHarness, startSched } from './harness.ts'
import { fixture, ReplayBox } from './replay-box.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const V2 = { relayFeatures: [SCHEDULES_FEATURE, SCHEDULES_FEATURE_V2] }

const start = (box: ReplayBox, relay = V2) => startSched({ box, relay, now: box.now })

describe('R1-2: the agent tool can write a times job and meta', () => {
  test('a proposal with times and meta reaches Chronos as written', async () => {
    const box = ReplayBox.times()
    box.answer('validate', {
      ok: true,
      normalized: fixture('chronos-0.4', 'validate-times-create').normalized,
      preview: fixture('chronos-0.4', 'validate-times-create').preview,
      expected_etag: fixture('chronos-0.4', 'validate-times-create').expected_etag,
    })
    h = await start(box)
    const r = await h.bridge.callTool('schedule_propose', {
      op: 'create',
      thread_id: 'general',
      reason: 'a beat',
      name: 'New Times',
      when: { type: 'times', days: 'weekdays', times: ['09:45', '12:15', '14:45', '17:15'] },
      meta: { sources: ['inbox'] },
      prompt: 'Check.\n',
      runner: 'headless',
      permissions: 'restricted',
      allowed_tools: ['Read'],
    })
    expect(r.isError).toBeFalsy()
    const sent = JSON.parse(box.callsOf('validate')[0]?.stdin ?? '{}')
    expect(sent.draft.when.times).toHaveLength(4)
    expect(sent.draft.meta).toEqual({ sources: ['inbox'] })
  })
})
