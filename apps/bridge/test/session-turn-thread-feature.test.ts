// R3-1 (#1544): `turn_thread_id` is a new key on the strict SessionState, so an older relay or app refuses the whole state that has it.
// The bridge names it only to a relay that lists SESSION_TURN_THREAD_FEATURE in `ready`, the way `as_of` waits for usage-as-of/1.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  SESSION_TURN_THREAD_FEATURE,
  SessionState,
  type SessionStateT,
  THREAD_SESSIONS_FEATURE,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness, waitFor } from './helpers.ts'

/** The state schema as it was before the field: strict, no `turn_thread_id` (what an older relay or cached app runs). */
const OldSessionState = SessionState.omit({ turn_thread_id: true }).strict()

const NOW = Date.parse('2026-12-13T12:00:00.000Z')
const state = (over: Partial<SessionStateT> = {}): SessionStateT => ({
  session_id: 'main-1',
  scope: 'main',
  source: 'hooks',
  capabilities: ['stop'],
  busy: true,
  turn_id: 'turn-1',
  turn_thread_id: 'general',
  rate_limits: [],
  surfaces: [],
  at: new Date(NOW).toISOString(),
  ...over,
})

describe('a real bridge over the FakeRelay', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })
  const sent = (hh: Harness) =>
    hh.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'session.state')
      .map((f) => (f.frame as unknown as { state: SessionStateT }).state)
      .filter((s) => s.scope === 'main')

  for (const [name, features, expected] of [
    ['an older relay', [THREAD_SESSIONS_FEATURE], undefined],
    ['a relay that lists the feature', [THREAD_SESSIONS_FEATURE, SESSION_TURN_THREAD_FEATURE], 'general'],
  ] as const) {
    test(
      `${name}: Main's state goes out ${expected ? 'with' : 'without'} turn_thread_id`,
      async () => {
        h = await startHarness({ relay: { relayFeatures: [...features] } })
        const hh = h
        hh.bridge.ctx.mod.liveState = () => state({ rate_limits: [{ kind: 'seven_day', percent: 27 }] })
        hh.bridge.optionCTick()
        await waitFor(() => sent(hh).length > 0)
        const s = sent(hh).at(-1) as SessionStateT
        expect(s.turn_thread_id).toBe(expected)
        expect(OldSessionState.safeParse(s).success).toBe(expected === undefined)
      },
      t(20_000),
    )
  }
})
