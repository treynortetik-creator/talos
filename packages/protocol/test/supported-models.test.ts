// session-supported-models/1: the inventory's `supported_models`. An older relay or app reads the inventory strictly, so a bridge learns from
// the relay's `ready` that the field may be sent. A bridge that lists session-thread-commands/1 is told; its hello has no room for one more.
import { expect, it } from 'vitest'
import { RELAY_FEATURES_V1, readyFeaturesFor } from '../src/features-cap.ts'
import { READY_WIDE_FEATURE, WIDE_FEATURES_FEATURE } from '../src/models.ts'
import { SESSION_THREAD_COMMANDS_FEATURE, SessionInventory } from '../src/session.ts'
import { SESSION_SUPPORTED_MODELS_FEATURE } from '../src/supported-models.ts'

it('is named in ready only to a bridge that sends session lists, and never to an app', () => {
  const relay = [...RELAY_FEATURES_V1]
  const F = SESSION_SUPPORTED_MODELS_FEATURE
  expect(F).toBe('session-supported-models/1')
  expect(readyFeaturesFor(relay, [SESSION_THREAD_COMMANDS_FEATURE], false)).toContain(F)
  expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], false)).not.toContain(F)
  expect(readyFeaturesFor(relay, [WIDE_FEATURES_FEATURE], true)).not.toContain(F)
})

it('an inventory is valid with and without the list', () => {
  const inv = { commands: [], models: [], efforts: [], mcp_servers: [], plugins: [], at: '2026-12-14T12:00:00.000Z' }
  const supported_models = [{ value: 'opus', label: 'Opus 5.5', efforts: ['low', 'high'] }]
  expect(SessionInventory.safeParse(inv).success).toBe(true)
  expect(SessionInventory.parse({ ...inv, supported_models }).supported_models).toEqual(supported_models)
})
