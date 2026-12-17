// #1812 part 2b: the owner's switch "Let my agent reply in Slack without asking" (`slack_auto_reply`) and the card key `slack_send`.
// The switch is the owner's signed setting: a connection page patch may set it, no agent proposal, config card or peer may, and a
// Slack send card never takes the generic "Always allow".
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig } from '../src/config.ts'
import {
  AGENT_CONFIG_REFUSED,
  BRIDGE_PAYLOAD_KEYS,
  cardOffersAlways,
  isAgentConfigPath,
  isConfigTrustPath,
  refusalFor,
  resolveConfigChanges,
} from '../src/config-propose.ts'
import { checkConfigPatch } from '../src/patches.ts'
import { HIGH_RISK_SETTING_PATHS, SETTINGS_TABLE } from '../src/settings-table.ts'

const CONN = 'cn_0123456789abcdefghijAB'
const base = defaultConfig

describe('the slack_auto_reply config key', () => {
  it('is optional and off by default: nothing is on unless the owner turned it on for that connection', () => {
    const none = AgentConfig.safeParse(base)
    expect(none.success && none.data.slack_auto_reply).toBeUndefined()
    const on = AgentConfig.safeParse({ ...base, slack_auto_reply: { [CONN]: true } })
    expect(on.success && on.data.slack_auto_reply).toEqual({ [CONN]: true })
  })

  it('reads anything but `true` for a real connection id as off', () => {
    const r = AgentConfig.safeParse({
      ...base,
      slack_auto_reply: { [CONN]: false, cn_short: true, [`${CONN.slice(0, -1)}Z`]: 'yes', other: 1 },
    })
    expect(r.success && r.data.slack_auto_reply).toEqual({})
    const bad = AgentConfig.safeParse({ ...base, slack_auto_reply: 'on' })
    expect(bad.success && bad.data.slack_auto_reply).toBeUndefined()
  })

  it('is a row of the table: high, the owner’s (a phone leaf), never the agent’s, refused by name', () => {
    const row = SETTINGS_TABLE.slack_auto_reply
    expect(row.risk).toBe('high')
    expect(row.agent).toBe(false)
    expect(row.phone).toBe('leaf')
    expect(row.refusedByName).toBe(true)
    expect(HIGH_RISK_SETTING_PATHS).toContain('slack_auto_reply')
    expect(AGENT_CONFIG_REFUSED as readonly string[]).toContain('slack_auto_reply')
  })

  it('an owner patch of one connection (on, or off with null) passes; nothing else under it', () => {
    expect(checkConfigPatch({ slack_auto_reply: { [CONN]: true } })).toEqual({ ok: true })
    expect(checkConfigPatch({ slack_auto_reply: { [CONN]: null } })).toEqual({ ok: true })
  })

  it('no agent proposal reaches it, and the refusal says the owner does it in Settings', () => {
    expect(isAgentConfigPath('slack_auto_reply')).toBe(false)
    expect(refusalFor('slack_auto_reply')).toMatch(/can't be changed by you/)
    for (const path of ['slack_auto_reply', `slack_auto_reply.${CONN}`]) {
      const r = resolveConfigChanges([{ path, value: true }], AgentConfig.parse(base))
      expect(r.ok, path).toBe(false)
    }
  })

  it('is a trust key: no settings card can ever carry it, and none can be "always allowed"', () => {
    expect(isConfigTrustPath('slack_auto_reply')).toBe(true)
    expect(isConfigTrustPath(`slack_auto_reply.${CONN}`)).toBe(true)
  })
})

const sendCard = (payload: unknown) => ({
  kind: 'message',
  risk: 'high',
  fields: [],
  payload,
})

describe('the slack_send card key', () => {
  it('is a payload key only the bridge writes', () => {
    expect(BRIDGE_PAYLOAD_KEYS as readonly string[]).toContain('slack_send')
  })

  it('the generic message Always allow never covers a Slack send card (even a low one an old bundle may offer)', () => {
    const slack = { v: 1, slack_send: { connection: CONN, channel: 'D0123ABCD', event_id: 'ev_1' } }
    expect(cardOffersAlways(sendCard(slack))).toBe(false)
    expect(cardOffersAlways({ ...sendCard(slack), risk: 'low' })).toBe(false)
    // the control: the same kind without the key is offered, so the refusal above is the key's doing
    expect(cardOffersAlways({ ...sendCard({ v: 1 }), risk: 'low' })).toBe(true)
  })

  it('a null slack_send is not the mark (only an object is)', () => {
    expect(cardOffersAlways({ ...sendCard({ v: 1, slack_send: null }), risk: 'low' })).toBe(true)
  })
})
