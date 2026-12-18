// #1812: `slack_reply` is written by the bridge only. No app, agent or owner `config.patch`, and no agent proposal, may set it, and an
// old bundle that does not know it strips it (AgentConfig is a plain object).
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig } from '../src/config.ts'
import { AGENT_CONFIG_REFUSED, isAgentConfigPath, refusalFor } from '../src/config-propose.ts'
import { checkConfigPatch } from '../src/patches.ts'
import { redact } from '../src/redact.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const base = defaultConfig

describe('the slack_reply config key', () => {
  it('is optional, kept when valid and read as absent when not', () => {
    const ok = AgentConfig.safeParse({ ...base, slack_reply: { [CONN]: { name: 'Support', status: 'set' } } })
    expect(ok.success && ok.data.slack_reply).toEqual({ [CONN]: { name: 'Support', status: 'set' } })
    const empty = AgentConfig.safeParse({ ...base, slack_reply: {} })
    expect(empty.success && empty.data.slack_reply).toEqual({})
    const none = AgentConfig.safeParse(base)
    expect(none.success && 'slack_reply' in none.data && none.data.slack_reply).toBeFalsy()
    const bad = AgentConfig.safeParse({ ...base, slack_reply: { [CONN]: { name: 'x', status: 'nope' } } })
    expect(bad.success && bad.data.slack_reply).toBeUndefined()
  })

  it('is refused in every config.patch, whoever sends it', () => {
    for (const v of [{}, { [CONN]: { name: 'Support', status: 'set' } }, null]) {
      expect(checkConfigPatch({ slack_reply: v })).toEqual({ ok: false, path: 'slack_reply' })
    }
    expect(checkConfigPatch({ slack_reply: { [CONN]: { status: 'set' } }, agent: { name: 'A' } })).toEqual({
      ok: false,
      path: 'slack_reply',
    })
  })

  it('is not a setting the agent may propose, and it is refused by name', () => {
    expect(isAgentConfigPath('slack_reply')).toBe(false)
    expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('slack_reply')
    expect(refusalFor('slack_reply')).toMatch(/can't change|not a setting|Settings/i)
  })
})

describe('redact and Slack tokens', () => {
  it('hides every token family, even a short one', () => {
    for (const t of [
      'xox' + 'b-1234567890-ab',
      'xox' + 'a-2-1234567890',
      'xox' + 'p-1234567890-abcd',
      'xox' + 'r-1234567890',
      'xox' + 's-1234567890',
    ]) {
      const out = redact(`failed with ${t} twice (${t})`)
      expect(out).not.toContain(t)
      expect(out).toContain('[redacted]')
    }
  })

  it('leaves words that are not tokens alone', () => {
    for (const s of ['xoxz-1234567890', 'xoxb-short', 'the xoxb prefix', 'box-1234567890-abcd']) {
      expect(redact(s)).toBe(s)
    }
  })
})
