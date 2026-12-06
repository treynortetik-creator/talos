import { describe, expect, it } from 'vitest'
import { pickClientIp, pickLockoutKey } from '../src/client-ip.ts'
import { loadEnv } from '../src/env.ts'
import * as relayIndex from '../src/index.ts'

const KEY = Buffer.alloc(32, 7).toString('base64')
const base = { PUBLIC_ORIGIN: 'https://relay.example.com', RP_ID: 'relay.example.com', DATA_KEY: KEY }

describe('flag:IGNORE_X_REAL_IP', () => {
  it('flag:IGNORE_X_REAL_IP off by default: X-Real-IP still wins (today)', () => {
    expect(loadEnv(base).IGNORE_X_REAL_IP).toBe(false)
    expect(loadEnv({ ...base, IGNORE_X_REAL_IP: '1' }).IGNORE_X_REAL_IP).toBe(true)
    expect(pickClientIp({ realIp: '203.0.113.9', xff: '198.51.100.4', remote: '127.0.0.1', hops: 1 })).toBe(
      '203.0.113.9',
    )
  })
  it('on: a spoofed X-Real-IP is ignored and the proxy-appended X-Forwarded-For hop is used', () => {
    const i = { realIp: '1.2.3.4', xff: '5.6.7.8, 198.51.100.4', remote: '127.0.0.1', hops: 1, ignoreRealIp: true }
    expect(pickClientIp(i)).toBe('198.51.100.4')
    expect(pickLockoutKey(i)).toBe('198.51.100.4')
    // no XFF at all: the socket, never the header
    expect(pickClientIp({ ...i, xff: undefined })).toBe('127.0.0.1')
    expect(pickLockoutKey({ ...i, xff: undefined })).toBeNull()
  })
})

describe('the address used for the rate limit and lockout', () => {
  it.each([
    { hops: 0, ignoreRealIp: false, expected: '127.0.0.1' },
    { hops: 0, ignoreRealIp: true, expected: '127.0.0.1' },
    { hops: 1, ignoreRealIp: false, expected: '192.0.2.4' },
    { hops: 1, ignoreRealIp: true, expected: '198.51.100.8' },
  ])(
    'agrees for hops=$hops and ignoreRealIp=$ignoreRealIp with mapped IPv4 addresses',
    ({ hops, ignoreRealIp, expected }) => {
      const input = {
        hops,
        ignoreRealIp,
        remote: '::ffff:127.0.0.1',
        realIp: '::ffff:192.0.2.4',
        xff: '203.0.113.1, ::ffff:198.51.100.8',
      }
      expect(pickClientIp(input)).toBe(expected)
      expect(pickLockoutKey(input)).toBe(expected)
    },
  )
})

describe('the bind host', () => {
  it('a set RELAY_BIND_HOST, even empty, never falls back to every address', () => {
    const f = (relayIndex as unknown as { bindHostFromEnv?: (v: string | undefined) => string | undefined })
      .bindHostFromEnv
    expect(f?.(undefined)).toBeUndefined()
    expect(f?.('127.0.0.1')).toBe('127.0.0.1')
    expect(f?.('')).toBe('127.0.0.1')
  })
})
