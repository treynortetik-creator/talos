// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { expect, it, spyOn } from 'bun:test'
import {
  claudeQueryEnvironment,
  claudeToolSearchOverride,
  withoutClaudeCanUseToolShadowedWarning,
} from '../../src/sdk-thread/query-environment.ts'

it('applies the configured cache lifetime only to delegated children', () => {
  const env = { PATH: '/bin' }
  expect(claudeQueryEnvironment(env, true, '5m').CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('5m')
  expect(claudeQueryEnvironment(env, false, '5m')).toBe(env)
  expect(claudeQueryEnvironment(env, true, undefined)).toBe(env)
  const explicit = { ...env, CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }
  expect(claudeQueryEnvironment(explicit, true, '5m')).toBe(explicit)
})

it('waits for MCP on resume and keeps explicit environment values', () => {
  const env = { PATH: '/bin' }
  expect(claudeQueryEnvironment(env, true, '1h', true)).toEqual({
    ...env,
    MCP_CONNECTION_NONBLOCKING: '0',
    CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
  })
  const explicit = { MCP_CONNECTION_NONBLOCKING: '1' }
  expect(claudeQueryEnvironment(explicit, false, undefined, true)).toBe(explicit)
})

it('pins auto tool search only for intermediate thresholds', () => {
  for (const value of ['auto', 'auto:10', 'auto:99.5', 'auto:x', 'auto:Infinity'])
    expect(claudeToolSearchOverride(value)).toBe('true')
  for (const value of [
    undefined,
    'true',
    'false',
    'auto:0',
    'auto:-5',
    'auto:100',
    'auto:1e2',
    'auto:1_000',
    'auto:1,000',
    'AUTO',
  ])
    expect(claudeToolSearchOverride(value)).toBeUndefined()
})

it('drops only the shadowed warning and restores the handler if opening throws', () => {
  const emit = spyOn(process, 'emitWarning').mockImplementation(() => {})
  try {
    expect(() =>
      withoutClaudeCanUseToolShadowedWarning(() => {
        process.emitWarning('shadowed', { code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED' })
        process.emitWarning('other', { code: 'OTHER' })
        throw new Error('open failed')
      }),
    ).toThrow('open failed')
    expect(emit.mock.calls).toEqual([['other', { code: 'OTHER' }]])
    expect(Object.is(process.emitWarning, emit)).toBe(true)
  } finally {
    emit.mockRestore()
  }
})
