// session.thread_inventory and its feature (session-thread-commands/1): the same gating as session-turn-thread/1. An older relay or app has no
// row for the frame and is never sent it; a bridge is told by the relay's `ready`, and only after the bridge's own hello listed the feature.
import { describe, expect, it } from 'vitest'
import { RELAY_FEATURES_V1, readyFeaturesFor } from '../src/features-cap.ts'
import { FRAME_TABLE, frameRow } from '../src/frame-table.ts'
import { parseFrame } from '../src/frames.ts'
import { FEATURES_MAX_V1, READY_WIDE_FEATURE, WIDE_FEATURES_FEATURE } from '../src/models.ts'
import { SESSION_THREAD_COMMANDS_FEATURE } from '../src/session.ts'

const frame = {
  v: 1,
  id: '01JBF3V7Q8K2M4N6P8R0S2T47A',
  ts: '2026-12-14T12:00:00.000Z',
  type: 'session.thread_inventory',
  thread_id: 'trip',
  inventory: {
    commands: [{ name: 'deploy', description: 'ship it', source: 'user', route: 'message' }],
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    at: '2026-12-14T12:00:00.000Z',
  },
}

describe('SESSION_THREAD_COMMANDS_FEATURE', () => {
  it('is named in ready only to a bridge whose hello lists it, wide or not, and never to an app list', () => {
    const relay = [...RELAY_FEATURES_V1]
    expect(readyFeaturesFor(relay, [SESSION_THREAD_COMMANDS_FEATURE], false)).toContain(SESSION_THREAD_COMMANDS_FEATURE)
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE, SESSION_THREAD_COMMANDS_FEATURE], false)).toContain(
      SESSION_THREAD_COMMANDS_FEATURE,
    )
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], false)).not.toContain(SESSION_THREAD_COMMANDS_FEATURE)
    expect(readyFeaturesFor(relay, [WIDE_FEATURES_FEATURE], true)).not.toContain(SESSION_THREAD_COMMANDS_FEATURE)
    // past the V1 twenty an older bridge reads, so it never sees the new name
    expect(readyFeaturesFor(relay, [SESSION_THREAD_COMMANDS_FEATURE], false).slice(0, FEATURES_MAX_V1)).not.toContain(
      SESSION_THREAD_COMMANDS_FEATURE,
    )
  })
})

describe('the session.thread_inventory frame', () => {
  it('parses from the bridge to the relay and from the relay to an app, and not the other ways', () => {
    expect(parseFrame(frame, { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(parseFrame(frame, { direction: 'relay_to_app' }).ok).toBe(true)
    expect(parseFrame(frame, { direction: 'app_to_relay' }).ok).toBe(false)
    expect(parseFrame(frame, { direction: 'relay_to_bridge' }).ok).toBe(false)
  })

  it('is ephemeral: never stored or acked by seq, and not a signed or durable frame', () => {
    expect(frameRow('session.thread_inventory')).toMatchObject({ durable: false, signed: null, consume: 'none' })
    expect(FRAME_TABLE['session.thread_inventory'].family).toBe('thread_commands')
  })

  it('refuses a malformed list: an oversize one, a thread id that is no thread, a row with an unknown source', () => {
    const rows = Array.from({ length: 401 }, () => frame.inventory.commands[0])
    expect(
      parseFrame({ ...frame, inventory: { ...frame.inventory, commands: rows } }, { direction: 'relay_to_app' }).ok,
    ).toBe(false)
    expect(parseFrame({ ...frame, thread_id: '../x' }, { direction: 'relay_to_app' }).ok).toBe(false)
    const weird = [{ ...frame.inventory.commands[0], source: 'weird' }]
    expect(
      parseFrame({ ...frame, inventory: { ...frame.inventory, commands: weird } }, { direction: 'relay_to_app' }).ok,
    ).toBe(false)
  })
})
