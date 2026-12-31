import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  checkConfigPatch,
  SETTINGS_TABLE,
  settingsTableProblems,
  verifyConfigPayload,
} from '../src/index.ts'

const config = AgentConfig.parse(defaultConfig)

it('phone settings allow explicit trust only and reject protected and unknown paths', () => {
  expect(settingsTableProblems(SETTINGS_TABLE)).toEqual([])
  expect(checkConfigPatch({ trust_mode: true }).ok).toBe(true)
  for (const patch of [
    { trust_mode: 'yes' },
    { work: null },
    { dev: { unlisted: 1 } },
    { rev: 1 },
    JSON.parse('{"__proto__":{"x":1}}'),
  ]) {
    expect(checkConfigPatch(patch).ok).toBe(false)
  }
})

describe('agent changes', () => {
  const allowed: Array<[string, unknown, unknown]> = [
    ['agent.name', 'Atlas', 'Talos'],
    ['dev.thread_fence', false, true],
  ]
  const notAllowed = [
    'version',
    'rev',
    'agent',
    'owner',
    'threads',
    'notifications',
    'work',
    'work.enabled',
    'work.retention',
    'voice_notes',
    'permission_relay',
    'trust_mode',
    'bug_webhook_url',
    'bug_webhook_host',
    'chat_keep_days', // only the owner shortens how long his chats are kept
    'no_such_setting',
  ]

  it('a card bound to an allowed path still applies; the same card naming any other path does not', () => {
    for (const [path, value, old] of allowed) {
      const r = verifyConfigPayload(
        { v: 1, base_rev: 0, reason: 'asked', changes: [{ path, old, new: value }] },
        config,
      )
      expect(r.ok, path).toBe(true)
    }
    for (const path of notAllowed) {
      const r = verifyConfigPayload(
        { v: 1, base_rev: 0, reason: 'asked', changes: [{ path, old: null, new: 'x' }] },
        config,
      )
      expect(r, path).toMatchObject({ ok: false, error: expect.stringContaining('a setting you may not change') })
    }
  })
})
