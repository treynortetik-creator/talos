// Importing the owner's Chrome logins: a fixture cookie database (sealed as Chrome seals it, both layouts), the profile list, the
// keychain behind a seam (the real one is never called) and the DevTools call against the stand-in Chrome.

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectCdp } from '../../src/browser/cdp.ts'
import {
  chromeProfiles,
  deriveCookieKey,
  importChromeLogins,
  openCookieValue,
} from '../../src/browser/chrome-import.ts'
import { chromeDir, KEY, NOW_SEC, PASSWORD, seal } from './chrome-fixture.ts'
import { FakeCdp } from './fake-cdp.ts'

const keychain =
  (pw = PASSWORD) =>
  async () =>
    pw

describe('Chrome profiles from Local State', () => {
  test('a missing or damaged Local State is no profiles, and a folder name that climbs out is dropped', () => {
    const dir = chromeDir({
      version: 20,
      cookies: [],
      profiles: { '../../etc': { name: 'x' }, 'a/b': { name: 'y' }, Default: { name: '' } },
    })
    expect(chromeProfiles(dir)).toEqual([{ folder: 'Default', name: 'Default' }])
    writeFileSync(join(dir, 'Local State'), '{not json')
    expect(chromeProfiles(dir)).toEqual([])
    expect(chromeProfiles(join(dir, 'nowhere'))).toEqual([])
  })
})

describe('opening and mapping one cookie', () => {
  const row = (host: string, value: string, hashed: boolean) => ({
    host_key: host,
    name: 'sid',
    value: '',
    encrypted_value: seal(host, value, hashed),
    path: '/',
    expires_utc: 0,
    is_secure: 0,
    is_httponly: 0,
    has_expires: 0,
    samesite: -1,
  })

  test('the key is the PBKDF2 of the password: a wrong password opens nothing', () => {
    expect(deriveCookieKey(PASSWORD).equals(KEY)).toBe(true)
    expect(openCookieValue(row('.example.com', 'abc', false), deriveCookieKey('wrong'), false)).toBeNull()
  })
})

describe('importing a profile into the panel browser', () => {
  let cdp: FakeCdp | undefined
  afterEach(() => {
    cdp?.stop()
    cdp = undefined
  })
  const run = (dir: string, profile = 'Default', pw = keychain()) => {
    cdp = new FakeCdp()
    const fake = cdp
    return importChromeLogins(profile, {
      chromeDir: dir,
      keychainPassword: pw,
      cdp: () => connectCdp(fake.url),
      nowSec: () => NOW_SEC,
    })
  }

  for (const version of [20, 24]) {
    test(`sets every cookie on the panel browser (database version ${version})`, async () => {
      const dir = chromeDir({
        version,
        cookies: [
          { host: '.example.com', name: 'sid', value: 'secret-1', secure: true, httpOnly: true, samesite: 1 },
          { host: 'www.example.com', name: 'pref', value: 'dark', path: '/app', expires: null },
          { host: '.example.org', name: 'clear', plain: 'in-the-clear' },
        ],
      })
      const r = await run(dir)
      expect(r).toEqual({ imported: 3, skipped: {} })
      const set = (cdp as FakeCdp).cookies
      expect(set.map((c) => [c.domain, c.name, c.value])).toEqual([
        ['.example.com', 'sid', 'secret-1'],
        ['www.example.com', 'pref', 'dark'],
        ['.example.org', 'clear', 'in-the-clear'],
      ])
      expect(set[0]).toMatchObject({
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        expires: NOW_SEC + 86_400,
      })
      expect(set[1]).toMatchObject({ path: '/app' })
      expect('expires' in (set[1] as object)).toBe(false)
      expect((cdp as FakeCdp).of('Storage.setCookies').length).toBe(1)
    })
  }

  test('a refused keychain imports nothing and says so; the password and values are not in the error', async () => {
    const dir = chromeDir({ version: 20, cookies: [{ host: '.example.com', name: 'a', value: 'secret-value' }] })
    const err = await run(dir, 'Default', async () => {
      throw new Error('Chrome Safe Storage was not given')
    }).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toContain('secret-value')
    expect((cdp as FakeCdp).cookies).toEqual([])
  })

  test('the profile database is copied: the original is not opened, and no copy is left behind', async () => {
    const dir = chromeDir({ version: 20, cookies: [{ host: '.example.com', name: 'a', value: 'b' }] })
    const left = () => readdirSync(tmpdir()).filter((n) => n.startsWith('talos-cookies-')).length
    const before = left()
    const orig = new Database(join(dir, 'Default', 'Network', 'Cookies'))
    orig.exec('BEGIN EXCLUSIVE') // an open of the original would now fail as locked; a copy reads fine
    try {
      await run(dir)
    } finally {
      orig.close()
    }
    expect((cdp as FakeCdp).cookies).toHaveLength(1)
    expect(left()).toBeLessThanOrEqual(before)
  })
})
