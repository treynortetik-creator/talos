// What the relay refuses to start with.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../src/auth/contract.ts'
import { pickClientIp, pickLockoutKey } from '../src/client-ip.ts'
import { apnsConfigFromEnv } from '../src/core/push-apns.ts'
import { loadEnv } from '../src/env.ts'
import * as relayIndex from '../src/index.ts'
import { migrate } from '../src/migrate.ts'
import { registerModules } from '../src/modules.ts'
import { createFakeServices, testEnv } from './helpers/fake-services.ts'
import { installTestAuth } from './helpers/test-auth.ts'

describe('seams', () => {
  afterEach(() => resetAuthImplementation())

  describe('relay seams', () => {
    it('registerModules boots in test, and refuses to boot with the test hook outside NODE_ENV=test', async () => {
      installTestAuth()
      await expect(registerModules(createFakeServices().services)).resolves.toBeUndefined()
      const prod = createFakeServices().services
      prod.env = testEnv({
        NODE_ENV: 'production',
        VAPID_PUBLIC_KEY: 'a',
        VAPID_PRIVATE_KEY: 'b',
        VAPID_SUBJECT: 'mailto:owner@example.com',
      })
      await expect(registerModules(prod)).rejects.toThrow(/refusing to boot/)
      resetAuthImplementation()
      await expect(registerModules(prod)).resolves.toBeUndefined()
    })
  })
})

describe('ignore real ip', () => {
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

  describe('the bind host', () => {
    it('a set RELAY_BIND_HOST, even empty, never falls back to every address', () => {
      const f = (relayIndex as unknown as { bindHostFromEnv?: (v: string | undefined) => string | undefined })
        .bindHostFromEnv
      expect(f?.(undefined)).toBeUndefined()
      expect(f?.('127.0.0.1')).toBe('127.0.0.1')
      expect(f?.('')).toBe('127.0.0.1')
    })
  })
})

describe('migrate', () => {
  function dirWith(files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'))
    for (const [p, sql] of Object.entries(files)) {
      mkdirSync(join(dir, p.split('/')[0] as string), { recursive: true })
      writeFileSync(join(dir, p), sql)
    }
    return dir
  }
  const tableNames = (db: Database.Database) =>
    (
      db
        .prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)

  describe('migration runner', () => {
    it('applies only new files on a later run', () => {
      const dir = dirWith({ 'core/0001_init.sql': 'create table core_a (id integer);' })
      const db = new Database(':memory:')
      migrate(db, { dir })
      writeFileSync(join(dir, 'core', '0002_more.sql'), 'create table core_b (id integer);')
      expect(migrate(db, { dir }).map((a) => a.name)).toEqual(['0002_more'])
    })

    it('one transaction per file: a failing file leaves nothing behind, earlier files stay applied', () => {
      const dir = dirWith({
        'core/0001_ok.sql': 'create table core_a (id integer);',
        'core/0002_bad.sql': 'create table core_b (id integer); insert into nope values (1);',
      })
      const db = new Database(':memory:')
      expect(() => migrate(db, { dir })).toThrow(/nope/)
      expect(tableNames(db)).toEqual(['_migrations', 'core_a'])
      expect(db.prepare('select name from _migrations').all()).toEqual([{ name: '0001_ok' }])
    })
  })
})

describe('env', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64')
  const base = { PUBLIC_ORIGIN: 'https://relay.example.com', RP_ID: 'relay.example.com', DATA_KEY: KEY }

  describe('relay env', () => {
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
})
