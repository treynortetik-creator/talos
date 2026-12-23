import { describe, expect, it } from 'vitest'
import { apnsConfigFromEnv } from '../src/core/push-apns.ts'
import { loadEnv } from '../src/env.ts'

const KEY = Buffer.alloc(32, 7).toString('base64')
const base = { PUBLIC_ORIGIN: 'https://relay.example.com', RP_ID: 'relay.example.com', DATA_KEY: KEY }

describe('relay env', () => {
  it('normalizes PUBLIC_ORIGIN (trailing slash, path) (path still rejected)', () => {
    expect(loadEnv({ ...base, PUBLIC_ORIGIN: 'https://relay.example.com/' }).PUBLIC_ORIGIN).toBe(
      'https://relay.example.com',
    )
    expect(() => loadEnv({ ...base, PUBLIC_ORIGIN: 'https://relay.example.com/x' })).toThrow(/PUBLIC_ORIGIN/)
  })
  it('requires origin, RP id and a 32-byte key', () => {
    expect(() => loadEnv({})).toThrow(/PUBLIC_ORIGIN/)
    expect(() => loadEnv({ ...base, DATA_KEY: 'short' })).toThrow(/DATA_KEY/)
    expect(() => loadEnv({ ...base, DATA_KEY: Buffer.alloc(16).toString('base64') })).toThrow(/DATA_KEY/)
  })
  it('RP_ID must be the origin host', () => {
    expect(() => loadEnv({ ...base, RP_ID: 'other.example.com' })).toThrow(/RP_ID/)
    expect(() => loadEnv({ ...base, PUBLIC_ORIGIN: 'https://relay.example.com/app' })).toThrow(/PUBLIC_ORIGIN/)
  })
  it('production needs https and VAPID settings', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/VAPID/)
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: 'production',
        PUBLIC_ORIGIN: 'http://relay.example.com',
        VAPID_PUBLIC_KEY: 'a',
        VAPID_PRIVATE_KEY: 'b',
        VAPID_SUBJECT: 'mailto:owner@example.com',
      }),
    ).toThrow(/https/)
    const ok = loadEnv({
      ...base,
      NODE_ENV: 'production',
      VAPID_PUBLIC_KEY: 'a',
      VAPID_PRIVATE_KEY: 'b',
      VAPID_SUBJECT: 'mailto:owner@example.com',
    })
    expect(ok.NODE_ENV).toBe('production')
  })
  it('JOIN_CODE_REPLACES is the first 8 hex characters of one invite hash, never a bare on/off', () => {
    expect(loadEnv(base).JOIN_CODE_REPLACES).toBeUndefined()
    expect(loadEnv({ ...base, JOIN_CODE_REPLACES: 'a1b2c3d4' }).JOIN_CODE_REPLACES).toBe('a1b2c3d4')
    for (const v of ['1', 'a1b2c3', 'A1B2C3D4', 'a1b2c3d4e'])
      expect(() => loadEnv({ ...base, JOIN_CODE_REPLACES: v }), v).toThrow(/JOIN_CODE_REPLACES/)
  })
  it('APNs variables never stop the relay booting: partial, malformed or the spec names all load', () => {
    const all = {
      APNS_KEY_ID: 'ABCDE12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_KEY_P8: 'k',
      APNS_BUNDLE_ID: 'com.example.talos',
    }
    expect(loadEnv(base).APNS_KEY_ID).toBeUndefined()
    expect(loadEnv({ ...base, ...all }).APNS_BUNDLE_ID).toBe('com.example.talos')
    expect(() => loadEnv({ ...base, APNS_KEY_ID: 'ABCDE12345' })).not.toThrow()
    expect(() => loadEnv({ ...base, ...all, APNS_TEAM_ID: 'short', APNS_KEY_ID: 'abc' })).not.toThrow()
    expect(() => loadEnv({ ...base, APNS_KEY: 'x', APNS_TOPIC: 'y' })).not.toThrow()
    expect(loadEnv({ ...base, APNS_KEY_ID: '', APNS_TEAM_ID: '' }).APNS_TEAM_ID).toBeUndefined()
  })
  it('apnsConfigFromEnv: all four good = a config; anything else = null and a warning that names variables, not values', () => {
    const lines: string[] = []
    const log = {
      debug() {},
      info() {},
      error() {},
      warn: (o: object | string) => void lines.push(JSON.stringify(o)),
      child() {
        return this
      },
    }
    const all = {
      APNS_KEY_ID: 'ABCDE12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_KEY_P8: 'SECRETKEYBODY',
      APNS_BUNDLE_ID: 'com.example.talos',
    }
    expect(apnsConfigFromEnv(all, log)).toEqual({
      keyId: 'ABCDE12345',
      teamId: 'TEAMID1234',
      keyP8: 'SECRETKEYBODY',
      bundleId: 'com.example.talos',
    })
    expect(apnsConfigFromEnv({}, log)).toBeNull()
    expect(lines).toEqual([]) // nothing set is not a mistake
    expect(apnsConfigFromEnv({ ...all, APNS_TEAM_ID: undefined }, log)).toBeNull()
    expect(apnsConfigFromEnv({ ...all, APNS_KEY_ID: 'abcde12345' }, log)).toBeNull()
    expect(apnsConfigFromEnv({ ...all, APNS_BUNDLE_ID: 'has space' }, log)).toBeNull()
    expect(lines.join('\n')).toMatch(/APNS_TEAM_ID/)
    expect(lines.join('\n')).toMatch(/APNS_KEY_ID/)
    expect(lines.join('\n')).not.toMatch(/SECRETKEYBODY|has space|abcde12345/)
  })

  describe('JOIN_CODE and JOIN_CODE_EXPIRES_AT', () => {
    const code = 'AbCdEfGhIjKlMnOpQrSt_-'
    it('a JOIN_CODE with no end is refused, and the message names the variable', () => {
      expect(() => loadEnv({ ...base, JOIN_CODE: code })).toThrow(/JOIN_CODE_EXPIRES_AT/)
    })
    it('the end must be a strict ISO time ending in Z', () => {
      for (const bad of [
        'tomorrow',
        '2026-12-09',
        '2026-12-09T10:00:00',
        '2026-12-09T10:00:00+01:00',
        '2026-12-09 10:00:00Z',
        'Dec 9 2026 10:00 GMT',
        '1796810400000',
        '2026-13-09T10:00:00Z',
        '',
      ])
        expect(() => loadEnv({ ...base, JOIN_CODE: code, JOIN_CODE_EXPIRES_AT: bad }), bad).toThrow(
          /JOIN_CODE_EXPIRES_AT/,
        )
    })
  })
})
