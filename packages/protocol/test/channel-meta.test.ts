import { describe, expect, it } from 'vitest'
import { CHANNEL_KINDS, CHANNEL_TRUSTS, ChannelMeta } from '../src/index.ts'

const ok = {
  chat_id: 'general',
  thread_id: 'general',
  thread_name: 'General',
  message_id: 'm_x',
  ts: '2026-10-28T15:00:00.000Z',
  kind: 'text',
  trust: 'owner',
}

describe('ChannelMeta', () => {
  it('accepts the always-present keys and optional extras including file_path_2..10', () => {
    expect(ChannelMeta.safeParse(ok).success).toBe(true)
    expect(
      ChannelMeta.safeParse({
        ...ok,
        user: 'owner',
        file_path: '/a',
        file_path_2: '/b',
        file_path_10: '/j',
        batch_count: '3',
      }).success,
    ).toBe(true)
  })
  it('every kind and trust in the spec is accepted, nothing else', () => {
    for (const kind of CHANNEL_KINDS) {
      const more =
        kind === 'peer_message'
          ? { trust: 'external', peer: 'work', peer_msg_id: 'msg_01HZX3K9M2Q4R5T6V7W8Y9ABCD', chain: '0' }
          : kind === 'fleet'
            ? { trust: 'agent', fleet_from: 'beta', fleet_job: 'fj_01HZX3K9M2Q4R5T6V7W8Y9ABCD', fleet_type: 'TASK' }
            : kind === 'onboarding'
              ? { trust: 'system' } // the setup hello is only ever the bridge's own text
              : {} // peer_message needs these (peer.test.ts)
      expect(ChannelMeta.safeParse({ ...ok, kind, ...more }).success, kind).toBe(true)
    }
    for (const trust of CHANNEL_TRUSTS) expect(ChannelMeta.safeParse({ ...ok, trust }).success, trust).toBe(true)
    expect(ChannelMeta.safeParse({ ...ok, kind: 'telepathy' }).success).toBe(false)
    expect(ChannelMeta.safeParse({ ...ok, trust: 'admin' }).success).toBe(false)
    // 7 of spec 4.3 (voice notes and live calls are archived) + schedule_run, schedule_held, spawn_request, share (V2 V1.3), handoff, wake (wake_me), peer_message, fleet, onboarding
    expect(CHANNEL_KINDS).toHaveLength(16)
  })
  it('the setup hello is trust system and nothing else', () => {
    expect(ChannelMeta.safeParse({ ...ok, kind: 'onboarding', trust: 'system' }).success).toBe(true)
    for (const trust of ['owner', 'owner_voice', 'external', 'agent'])
      expect(ChannelMeta.safeParse({ ...ok, kind: 'onboarding', trust }).success, trust).toBe(false)
  })
  it('rejects hyphenated keys, non-string values and chat_id != thread_id', () => {
    expect(ChannelMeta.safeParse({ ...ok, 'thread-id': 'x' }).success).toBe(false)
    expect(ChannelMeta.safeParse({ ...ok, duration_s: 4 }).success).toBe(false)
    expect(ChannelMeta.safeParse({ ...ok, chat_id: 'other' }).success).toBe(false)
  })
})
