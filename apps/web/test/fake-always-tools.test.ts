// The made-up bridge keeps an Always allow on a tool rule with the real bridge's checks, and never answers a call on it (fake mode and the phone specs rely on it).
import { alwaysToolHash, type CardT, composePermissionCard, sessionRulesHash } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { createFakeClient } from '../src/lib/fakeClient.ts'

const RULES = [{ tool: 'Bash', content: 'git status' }]
const make = (id: string, scope: string): CardT => {
  const c = composePermissionCard({
    request: { request_id: 'abcde', tool_name: 'Bash', description: 'x', input_preview: '{"command": "git status"}' },
    card_id: id,
    thread_id: 'general',
    now: Date.now(),
    client_version: '2.1.312',
    session_allow: { rules: RULES },
  })
  return { ...c, session_allow: { rules: RULES, always_scope: scope } } as CardT
}
const C1 = 'c_01JBF3V7Q8K2M4N6P8R0S2T4A1'
const C2 = 'c_01JBF3V7Q8K2M4N6P8R0S2T4A2'
const tap = (c: ReturnType<typeof createFakeClient>, card: CardT, over: Record<string, unknown> = {}) =>
  c.resolveCard(card.id, {
    action: 'primary',
    payloadHash: card.payload_hash,
    session: true,
    sessionHash: sessionRulesHash(RULES),
    always: true,
    alwaysHash: alwaysToolHash(RULES, 'main'),
    ...over,
  })

describe('the made-up bridge and an Always allow on a tool rule', () => {
  it('keeps the rules on a matching signed tap, and the same call still raises its card (Claude Code allows it, not the bridge)', async () => {
    const c = createFakeClient()
    const card = make(C1, 'main')
    c.raisePermissionCard(card)
    await tap(c, card)
    expect(c.store.getState().config?.always_allow_tools?.map((e) => `${e.scope} ${e.content}`)).toEqual([
      'main git status',
    ])
    c.raisePermissionCard(make(C2, 'main'))
    expect(c.store.getState().cards.some((x) => x.id === C2)).toBe(true)
    const lines = c.store.getState().messages.general ?? []
    expect(lines.some((m) => (m.text ?? '').startsWith('Allowed by your Always allow'))).toBe(false)
  })

  it('keeps nothing when the hash is not the one for these rules and this scope', async () => {
    const c = createFakeClient()
    const card = make(C1, 'main')
    c.raisePermissionCard(card)
    await tap(c, card, { alwaysHash: alwaysToolHash(RULES, 'trip') })
    expect(c.store.getState().config?.always_allow_tools).toBeUndefined()
  })

  it('removing the rule in a config patch empties the list', async () => {
    const c = createFakeClient()
    const card = make(C1, 'main')
    c.raisePermissionCard(card)
    await tap(c, card)
    await c.patchConfig({ always_allow_tools: [] })
    expect(c.store.getState().config?.always_allow_tools).toEqual([])
  })
})
