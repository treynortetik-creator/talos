// A presence frame reaches the store with every field the protocol gives it: one that onPresence forgets is a feature an open app
// never sees (the restart button of a disconnected agent, #2181; Schedules before that). A new field must be added to FULL here.
import { Presence, type PresenceT } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { onPresence } from '../../src/lib/socket-frames-threads.ts'

const FULL: Required<PresenceT> = {
  bridge_online: true,
  last_seen: '2026-12-22T00:00:00.000Z',
  queue_depth: 2,
  features: ['schedules/1'],
  features_at: '2026-12-22T00:00:00.000Z',
  main: 'signin',
  superseded: true,
  restart_helper: true,
}

const applied = (p: PresenceT) => {
  let state: { presence?: PresenceT } = {}
  const set = (fn: (s: object) => object) => {
    state = { ...state, ...fn(state) }
  }
  onPresence({ appliedSync: { seen: false }, set } as never, p as never)
  return state.presence
}

it('keeps every field of presence, and drops each one the next frame lacks', () => {
  expect(Object.keys(FULL).sort()).toEqual(Object.keys(Presence.shape).sort())
  expect(applied(FULL)).toEqual(FULL)
  const bare = { bridge_online: false, last_seen: null, queue_depth: 0 }
  expect(applied(bare)).toEqual(bare)
})
