import { expect, test } from 'vitest'
import { LIMITS } from '../../src/auth/limits.ts'
import { EphemeralRouter } from '../../src/core/ephemeral.ts'
import { READ_BUCKETS } from '../../src/core/read-buckets.ts'

test('every per-socket read bucket the hub registers has a limit', () => {
  const missing = Object.entries(READ_BUCKETS).filter(([, name]) => !LIMITS[name as string])
  expect(missing).toEqual([])
})

test('mcp_sign_in_start is rate limited per socket ("a few a minute at most")', () => {
  const now = 1_700_000_000_000
  const errors: string[] = []
  const r = new EphemeralRouter({
    clock: { now: () => now, setTimeout: () => 0, clearTimeout: () => {} } as never,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
    bridgeOnline: () => true,
    sendBridge: () => {},
    sendToApp: () => true,
    appError: (_s, code) => void errors.push(code),
  })
  r.register('mcp_sign_in_start', 'mcp_sign_in_started', READ_BUCKETS.mcp_sign_in_start ?? 'memory')
  let reached = 0
  for (let i = 0; i < 200; i++) {
    const before = errors.length
    r.onRequest('sock1', { id: `f${i}`, type: 'mcp_sign_in_start', request_id: `r${i}` }, {})
    if (errors.length === before) reached++
    r.onResponse({ type: 'mcp_sign_in_started', request_id: `r${i}` }, {})
  }
  expect(errors).toContain('rate_limited')
  expect(reached).toBeLessThanOrEqual(6)
})
