// Claude Code integration frames, config, errors, step-up and enrollment (docs/CLAUDE-CODE.md C2.5, C3.6, C4.4, C10
// WP-C0.5). Owner frames are strict with no defaults; controls are fresh and bound to the turn the phone showed.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  AgentConfig,
  bindingMac,
  CardResolveFrame,
  CONFIG_PATCH_ALLOWLIST,
  CodexArgError,
  CodexRunSummary,
  checkConfigPatch,
  codexExecArgv,
  codexReplyText,
  DeviceEnrolledFrame,
  DIRECTION_TYPES,
  deriveEnrollBind,
  newEnrollCode,
  OWNER_FRAME_TYPES,
  routes,
  SESSION_OWNER_FRAME_TYPES,
  SessionControlFrame,
  verifyBinding,
  verifyEnrollment,
} from '../src/index.ts'
import { loadExample, loadFixtures, loadTestKey } from './helpers.ts'

const fixtures = loadFixtures()
const AT = '2026-10-29T12:00:00.000Z'
const env = (type: string) => ({ v: 1, type, id: '01JBF3V7Q8K2M4N6P8R0S2T4C0', ts: AT })
const owner = { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', osig: 'A'.repeat(86) }

describe('session frames (C2.5)', () => {
  it('session.control and session.spawn are owner frames, app→relay→bridge', () => {
    expect([...SESSION_OWNER_FRAME_TYPES].sort()).toEqual(['session.control', 'session.spawn'])
    for (const t of SESSION_OWNER_FRAME_TYPES) {
      expect(OWNER_FRAME_TYPES as readonly string[]).toContain(t)
      expect(DIRECTION_TYPES.app_to_relay as readonly string[]).toContain(t)
      expect(DIRECTION_TYPES.relay_to_bridge as readonly string[]).toContain(t)
      expect(DIRECTION_TYPES.bridge_to_relay as readonly string[]).not.toContain(t)
    }
  })
  it('session.control: stop needs turn_id; command needs a command; others take none', () => {
    const ok = { ...env('session.control'), control_id: '01JBF3V7Q8K2M4N6P8R0S2T4C1', thread_id: 'general', ...owner }
    expect(SessionControlFrame.safeParse({ ...ok, action: 'stop', turn_id: 't1' }).success).toBe(true)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'stop' }).success).toBe(false)
    expect(
      SessionControlFrame.safeParse({ ...ok, action: 'command', command: 'context', source: 'builtin' }).success,
    ).toBe(true)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'command', command: 'context' }).success).toBe(false) // R3
    // type_command carries the listed row's own source; the mod-run command stays built-in only
    const typedFrame = { ...ok, action: 'type_command', command: 'deploy' }
    for (const source of ['builtin', 'plugin', 'user', 'mcp'])
      expect(SessionControlFrame.safeParse({ ...typedFrame, source }).success).toBe(true)
    expect(SessionControlFrame.safeParse({ ...typedFrame, source: 'elsewhere' }).success).toBe(false)
    expect(SessionControlFrame.safeParse({ ...typedFrame }).success).toBe(false)
    expect(
      SessionControlFrame.safeParse({ ...ok, action: 'command', command: 'deploy', source: 'plugin' }).success,
    ).toBe(false)
    expect(
      SessionControlFrame.safeParse({ ...ok, action: 'command', command: 'context', source: 'user' }).success,
    ).toBe(false)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'stop', turn_id: 't1', source: 'builtin' }).success).toBe(
      false,
    )
    expect(SessionControlFrame.safeParse({ ...ok, action: 'command' }).success).toBe(false)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'compact', command: 'context' }).success).toBe(false)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'clear', turn_id: 't1' }).success).toBe(false)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'model' }).success).toBe(false) // dropped in rev 2
    expect(SessionControlFrame.safeParse({ ...ok, action: 'compact', args: 'x'.repeat(501) }).success).toBe(false)
    expect(SessionControlFrame.safeParse({ ...ok, action: 'compact', sneaky: 1 }).success).toBe(false)
  })
})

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
  it('permission_stepup and sessions_view are gone: a patch naming them is refused (config_field_forbidden path)', () => {
    for (const f of ['permission_stepup', 'sessions_view']) {
      expect(CONFIG_PATCH_ALLOWLIST as readonly string[], f).not.toContain(f)
      expect(checkConfigPatch({ [f]: 'high' })).toEqual({ ok: false, path: f })
    }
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
  it('the summary carries only wrapped text; replies are prefixed Codex:', () => {
    expect(
      CodexRunSummary.safeParse({ ok: true, summary_wrapped: 'x', files: [], usage: {}, thread_id: 'general' }).success,
    ).toBe(true)
    expect(
      CodexRunSummary.safeParse({
        ok: true,
        summary_wrapped: 'x',
        last_message_path: '/tmp/x',
        files: [],
        usage: {},
        thread_id: 'general',
      }).success,
    ).toBe(false)
    expect(codexReplyText('Looks fine.')).toBe('Codex: Looks fine.')
  })
})
