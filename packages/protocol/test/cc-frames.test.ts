// Claude Code integration frames, config, errors, step-up and enrollment (docs/CLAUDE-CODE.md C2.5, C3.6, C4.4, C10
// WP-C0.5). Owner frames are strict with no defaults; controls are fresh and bound to the turn the phone showed.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  AgentConfig,
  bindingMac,
  CardResolveFrame,
  CodexArgError,
  codexExecArgv,
  DeviceEnrolledFrame,
  deriveEnrollBind,
  newEnrollCode,
  routes,
  verifyBinding,
  verifyEnrollment,
} from '../src/index.ts'
import { loadExample, loadFixtures, loadTestKey } from './helpers.ts'

const fixtures = loadFixtures()

describe("no step-up (owner ruling 2026-11-14): an old app's assertion is accepted and never read", () => {
  it('card.resolve from an older app may still carry `stepup`; it parses, and nothing in the protocol checks it', () => {
    const base = fixtures['card.resolve'] as Record<string, unknown>
    const stepup = {
      credential_id: 'Y3JlZA',
      authenticator_data: 'YXV0aA',
      client_data_json: 'Y2RqCg',
      signature: 'c2ln',
    }
    expect(CardResolveFrame.safeParse({ ...base, stepup }).success).toBe(true)
    expect(CardResolveFrame.safeParse({ ...base, always: true }).success).toBe(true)
    expect(CardResolveFrame.safeParse({ ...base, always: false }).success).toBe(false)
  })
})

describe('enrollment binding covers the passkey public key (C3.6)', () => {
  const key = loadTestKey()
  const COSE = 'pQECAyYgASFYIBrjb2yvbS1rZWlRqcQ'
  it('with a credential key, the binding verifies only with that key', async () => {
    const code = newEnrollCode()
    const b = bindingMac(deriveEnrollBind(code), key.deviceId, key.publicJwk, COSE)
    expect(verifyBinding(code, key.deviceId, key.publicJwk, b, COSE)).toBe(true)
    expect(verifyBinding(code, key.deviceId, key.publicJwk, b, `${COSE}x`)).toBe(false)
    expect(verifyBinding(code, key.deviceId, key.publicJwk, b)).toBe(false) // a relay that strips the key fails
    expect(await verifyEnrollment(code, key.deviceId, key.publicJwk, b, COSE)).toBe(true)
  })
  it('without one, the old binding still verifies (devices enrolled before)', () => {
    const code = newEnrollCode()
    const b = bindingMac(deriveEnrollBind(code), key.deviceId, key.publicJwk)
    expect(verifyBinding(code, key.deviceId, key.publicJwk, b)).toBe(true)
    expect(verifyBinding(code, key.deviceId, key.publicJwk, b, COSE)).toBe(false) // a relay that adds one fails
  })
  it('device.enrolled and device/verify accept an optional credential_public_key', () => {
    const f = fixtures['device.enrolled'] as Record<string, unknown>
    expect(DeviceEnrolledFrame.safeParse({ ...f, credential_public_key: COSE }).success).toBe(true)
    const req = routes.deviceVerify.req
    expect(
      req.safeParse({
        device: { id: key.deviceId, name: 'Phone', pubkey_jwk: key.publicJwk },
        binding: 'B'.repeat(43),
        code_auth: 'x',
        credential_public_key: COSE,
      }).success,
    ).toBe(true)
  })
})

describe('config fields (C3.6, C4.4)', () => {
  it('a saved false stays false; a config with no permission_relay key stays off (existing installs never flip)', () => {
    const base = loadExample('default') as Record<string, unknown>
    expect(AgentConfig.parse({ ...base, permission_relay: false }).permission_relay).toBe(false)
    const { permission_relay: _drop, ...noKey } = base
    expect(AgentConfig.parse(noKey).permission_relay).toBe(false)
  })
  it('an old config.json that still carries the removed keys loads, and the keys are dropped', () => {
    const current = JSON.parse(
      readFileSync(new URL('../fixtures/frames/config.sync.json', import.meta.url), 'utf8'),
    ).config
    const old = { ...current, permission_stepup: 'off', sessions_view: false }
    const c = AgentConfig.parse(old)
    expect(c).not.toHaveProperty('permission_stepup')
    expect(c).not.toHaveProperty('sessions_view')
  })
})

describe('Codex hand-off (C6.2)', () => {
  const base = {
    dir: '/tmp/work',
    sandbox: 'read-only' as const,
    prompt: 'Review this diff',
    lastMessagePath: '/tmp/run/last.md',
  }
  it('a prompt that looks like a flag stays a prompt', () => {
    expect(codexExecArgv({ ...base, prompt: '--dangerously-bypass-approvals-and-sandbox' }).at(-1)).toBe(
      '--dangerously-bypass-approvals-and-sandbox',
    )
  })
  it('refuses relative paths, danger-full-access and empty prompts', () => {
    expect(() => codexExecArgv({ ...base, dir: 'work' })).toThrow(CodexArgError)
    expect(() => codexExecArgv({ ...base, sandbox: 'danger-full-access' as never })).toThrow(CodexArgError)
    expect(() => codexExecArgv({ ...base, images: ['rel.png'] })).toThrow(CodexArgError)
    expect(() => codexExecArgv({ ...base, prompt: '  ' })).toThrow(CodexArgError)
    expect(() => codexExecArgv({ ...base, dir: '/tmp/a\nb' })).toThrow(CodexArgError)
  })
})
