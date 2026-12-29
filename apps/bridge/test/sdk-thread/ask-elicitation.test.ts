// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { expect, test } from 'bun:test'
import type { SdkElicitationT } from '@talos-app/protocol'
import {
  claudeMcpElicitationAcceptance,
  elicitationGrantKey,
  elicitationRefusalLine,
  elicitationResult,
} from '../../src/sdk-thread/ask-elicitation.ts'

const request = { serverName: 'example', message: 'Continue?', mode: 'form' as const }
const form = (properties: Record<string, unknown>, required?: readonly string[]): SdkElicitationT => ({
  ...request,
  requestedSchema: { type: 'object', properties, ...(required ? { required } : {}) },
})

test('has no answer for URL mode, malformed forms or a form asking for a value', () => {
  for (const input of [
    { ...request, mode: 'url', url: 'https://example.com' },
    form({ reason: { type: 'string' } }, ['reason']),
    form({ grant: { type: 'string', enum: ['always', 'session'] } }, ['grant']),
    form({ grant: { type: 'string', enum: ['deny', 'always'], default: 'always' } }, ['grant']),
    form({ limit: { type: 'number', default: 500 } }, ['limit']),
    form({ broken: { enum: [1] } }),
    request,
  ] satisfies readonly SdkElicitationT[]) {
    expect(claudeMcpElicitationAcceptance(input)).toBeUndefined()
  }
})

test('returns the one-time consent only when approved and cancels an unanswered form', () => {
  const acceptance = { action: 'accept' as const, content: { decision: 'once', remember: false } }
  expect(elicitationResult('accept', acceptance)).toEqual(acceptance)
  expect(elicitationResult('acceptForSession', acceptance)).toEqual(acceptance)
  expect(elicitationResult('decline', acceptance)).toEqual({ action: 'decline' })
  expect(elicitationResult('cancel', acceptance)).toEqual({ action: 'cancel' })
  expect(elicitationResult('accept', undefined)).toEqual({ action: 'cancel' })
})

test('scopes grants to the server and exact message and keeps audit logs free of field values', () => {
  expect(elicitationGrantKey('example', 'Continue?')).toBe('example\0Continue?')
  expect(elicitationGrantKey('ex', 'ample\0Continue?')).not.toBe(elicitationGrantKey('ex\0ample', 'Continue?'))
  const line = elicitationRefusalLine(form({ reason: { default: 'private field value' } }))
  expect(line).toContain('example')
  expect(line).toContain('form')
  expect(line).not.toContain('private field value')
})
