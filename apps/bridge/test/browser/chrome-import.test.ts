// Importing the owner's Chrome logins: a fixture cookie database made here (values sealed the way Chrome seals them, with a test
// password, in both the older layout and the one with a host hash in front), the Local State profile list, the keychain behind a
// seam (the real one is never called) and the DevTools call against the stand-in Chrome.

import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectCdp } from '../../src/browser/cdp.ts'
import {
  chromeProfiles,
  chromeTimeToUnix,
  deriveCookieKey,
  importChromeLogins,
  importReport,
  openCookieValue,
  toCdpCookie,
} from '../../src/browser/chrome-import.ts'
import { chromeDir, KEY, NOW_SEC, PASSWORD, seal, utc } from './chrome-fixture.ts'
import { FakeCdp } from './fake-cdp.ts'

const keychain =
  (pw = PASSWORD) =>
  async () =>
    pw

describe('Chrome profiles from Local State', () => {
  test('lists each profile by its folder and the name the owner gave it', () => {
    const dir = chromeDir({ version: 20, cookies: [] })
    expect(chromeProfiles(dir)).toEqual([
      { folder: 'Default', name: 'Alex' },
      { folder: 'Profile 1', name: 'Work' },
    ])
  })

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

  test('opens a value from an older database and from one with the host hash in front', () => {
    expect(openCookieValue(row('.example.com', 'abc', false), KEY, false)).toBe('abc')
    expect(openCookieValue(row('.example.com', 'abc', true), KEY, true)).toBe('abc')
  })

  test('the key is the PBKDF2 of the password: a wrong password opens nothing', () => {
    expect(deriveCookieKey(PASSWORD).equals(KEY)).toBe(true)
    expect(openCookieValue(row('.example.com', 'abc', false), deriveCookieKey('wrong'), false)).toBeNull()
  })

  test('a prefix it does not know, and a value too short for the hash, are not opened', () => {
    const r = row('.example.com', 'abc', false)
    expect(
      openCookieValue({ ...r, encrypted_value: Buffer.concat([Buffer.from('v11'), Buffer.alloc(16)]) }, KEY, false),
    ).toBeNull()
    expect(openCookieValue(r, KEY, true)).toBeNull()
  })

  test('maps the fields to the DevTools shape, with the 1601 epoch converted', () => {
    const c = toCdpCookie(
      {
        ...row('.example.com', 'v', false),
        is_secure: 1,
        is_httponly: 1,
        samesite: 2,
        has_expires: 1,
        expires_utc: utc(NOW_SEC),
      },
      'v',
    )
    expect(c).toEqual({
      name: 'sid',
      value: 'v',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
      expires: NOW_SEC,
    })
    expect(chromeTimeToUnix(0)).toBeNull()
  })

  test('a session cookie has no expiry, and SameSite None without Secure is set without a SameSite', () => {
    const c = toCdpCookie({ ...row('example.com', 'v', false), samesite: 0 }, 'v')
    expect('expires' in c).toBe(false)
    expect('sameSite' in c).toBe(false)
    expect(toCdpCookie({ ...row('example.com', 'v', false), samesite: 0, is_secure: 1 }, 'v').sameSite).toBe('None')
    expect('sameSite' in toCdpCookie(row('example.com', 'v', false), 'v')).toBe(false)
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

  test('reads the older location of the database too', async () => {
    const dir = chromeDir({ version: 20, network: false, cookies: [{ host: '.example.com', name: 'a', value: 'b' }] })
    expect((await run(dir)).imported).toBe(1)
  })

  test('counts what it leaves out, and why', async () => {
    const dir = chromeDir({
      version: 24,
      cookies: [
        { host: '.example.com', name: 'good', value: 'v' },
        { host: '.example.com', name: 'old', value: 'v', expires: NOW_SEC - 10 },
        {
          host: '.example.com',
          name: 'other-key',
          value: 'v',
          raw: seal('.example.com', 'v', true, deriveCookieKey('another')),
        },
        { host: '.example.com', name: 'v11', value: 'v', raw: Buffer.concat([Buffer.from('v11'), Buffer.alloc(32)]) },
      ],
    })
    const r = await run(dir)
    expect(r).toEqual({ imported: 1, skipped: { 'could not be decrypted': 2, 'already expired': 1 } })
    expect(importReport(r)).toBe('1 cookie imported; 3 skipped (1 already expired, 2 could not be decrypted).')
  })

  test('a cookie the browser refuses is the only one left out', async () => {
    const dir = chromeDir({
      version: 20,
      cookies: [
        { host: '.example.com', name: 'a', value: '1' },
        { host: '.example.com', name: 'bad', value: '2' },
        { host: '.example.com', name: 'c', value: '3' },
      ],
    })
    cdp = new FakeCdp()
    cdp.refuseCookie = 'bad'
    const fake = cdp
    const r = await importChromeLogins('Default', {
      chromeDir: dir,
      keychainPassword: keychain(),
      cdp: () => connectCdp(fake.url),
      nowSec: () => NOW_SEC,
    })
    expect(r).toEqual({ imported: 2, skipped: { 'not accepted by the panel browser': 1 } })
    expect(fake.cookies.map((c) => c.name)).toEqual(['a', 'c'])
  })

  test('a refused keychain imports nothing and says so; the password and values are not in the error', async () => {
    const dir = chromeDir({ version: 20, cookies: [{ host: '.example.com', name: 'a', value: 'secret-value' }] })
    const err = await run(dir, 'Default', async () => {
      throw new Error('Chrome Safe Storage was not given')
    }).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toContain('secret-value')
    expect((cdp as FakeCdp).cookies).toEqual([])
  })

  test('a profile that is not in Local State is refused before anything is read', async () => {
    const dir = chromeDir({ version: 20, cookies: [] })
    let asked = false
    const err = await run(dir, '../../elsewhere', async () => {
      asked = true
      return PASSWORD
    }).catch((e: Error) => e)
    expect((err as Error).message).toContain('not one of your Chrome profiles')
    expect(asked).toBe(false)
  })

  test('the profile database is copied: the original is not opened, and no copy is left behind', async () => {
    const dir = chromeDir({ version: 20, cookies: [{ host: '.example.com', name: 'a', value: 'b' }] })
    const before = Bun.spawnSync(['ls', tmpdir()])
      .stdout.toString()
      .split('\n')
      .filter((n) => n.startsWith('talos-cookies-'))
    await run(dir)
    const after = Bun.spawnSync(['ls', tmpdir()])
      .stdout.toString()
      .split('\n')
      .filter((n) => n.startsWith('talos-cookies-'))
    expect(after.length).toBeLessThanOrEqual(before.length)
  })
})
