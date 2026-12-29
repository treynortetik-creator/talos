import { describe, expect, it } from 'vitest'
import {
  bindingMac,
  CodexArgError,
  codexExecArgv,
  deriveEnrollBind,
  newEnrollCode,
  verifyBinding,
  verifyEnrollment,
} from '../src/index.ts'
import { loadTestKey } from './helpers.ts'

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
