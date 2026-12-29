// Brings the owner's Chrome logins into the browser panel's Chrome: reads one of his Chrome profiles' cookies (a copy of the
// database, because Chrome holds the original locked), opens them with the "Chrome Safe Storage" password the login keychain
// gives (macOS asks the owner once), and sets them on the panel's browser through the DevTools connection. The password, the key
// and the cookie values stay in this function's memory: nothing here logs one, and the result carries counts only.

import { Database } from 'bun:sqlite'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Cdp } from './cdp.ts'

export type ChromeProfile = { folder: string; name: string; used?: number }

/** The Chrome the owner uses, as macOS keeps it. */
export const chromeUserDir = (userHome: string): string =>
  join(userHome, 'Library', 'Application Support', 'Google', 'Chrome')

/** The profiles in Chrome's `Local State`, by folder: what the owner calls each, and where its cookies live. Empty when it cannot be read. */
export function chromeProfiles(chromeDir: string): ChromeProfile[] {
  let state: unknown
  try {
    state = JSON.parse(readFileSync(join(chromeDir, 'Local State'), 'utf8'))
  } catch {
    return []
  }
  const cache = (state as { profile?: { info_cache?: unknown } } | null)?.profile?.info_cache
  if (typeof cache !== 'object' || cache === null) return []
  const out: ChromeProfile[] = []
  for (const [folder, info] of Object.entries(cache)) {
    // a folder name is one path segment of Chrome's own: anything else is never joined to a path
    if (!/^[\w ().-]{1,64}$/.test(folder) || folder.includes('..')) continue
    const { name, active_time: used } = (info ?? {}) as { name?: unknown; active_time?: unknown }
    out.push({
      folder,
      name: typeof name === 'string' && name.trim() !== '' ? name.trim() : folder,
      ...(typeof used === 'number' ? { used } : {}),
    })
  }
  return out
}

/** The key Chrome on macOS derives from its Safe Storage password. */
export const deriveCookieKey = (password: string): Buffer => pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')

/** Chrome's 1601-epoch microseconds as a Unix time in seconds, or null for a session cookie (0). */
export function chromeTimeToUnix(utc: number): number | null {
  if (!Number.isFinite(utc) || utc <= 0) return null
  return utc / 1e6 - 11_644_473_600
}

export type CookieRow = {
  host_key: string
  name: string
  value: string
  encrypted_value: Uint8Array
  path: string
  expires_utc: number
  is_secure: number
  is_httponly: number
  has_expires: number
  samesite: number
}

export type CdpCookie = {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite?: 'None' | 'Lax' | 'Strict'
  expires?: number
}

/** Why a cookie was left out, in plain words. */
export type SkipReason = 'could not be decrypted' | 'already expired' | 'not accepted by the panel browser'

/**
 * A cookie's value in the clear, or null when it cannot be opened (a prefix this reader does not know, a damaged value). A
 * database of version 24 or newer puts the SHA-256 of the cookie's host in front of the value.
 */
export function openCookieValue(row: CookieRow, key: Buffer, hashed: boolean): string | null {
  const enc = Buffer.from(row.encrypted_value)
  if (enc.length === 0) return row.value
  if (enc.subarray(0, 3).toString('latin1') !== 'v10') return null
  try {
    const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
    let plain = Buffer.concat([d.update(enc.subarray(3)), d.final()])
    if (hashed) {
      if (plain.length < 32) return null
      plain = plain.subarray(32)
    }
    return plain.toString('utf8')
  } catch {
    return null
  }
}

const SAME_SITE = { 0: 'None', 1: 'Lax', 2: 'Strict' } as const

export function toCdpCookie(row: CookieRow, value: string): CdpCookie {
  const secure = row.is_secure !== 0
  const same = SAME_SITE[row.samesite as 0 | 1 | 2]
  const expires = row.has_expires !== 0 ? chromeTimeToUnix(row.expires_utc) : null
  return {
    name: row.name,
    value,
    domain: row.host_key,
    path: row.path || '/',
    secure,
    httpOnly: row.is_httponly !== 0,
    // SameSite=None only goes with Secure: the browser refuses the pair otherwise, so the cookie is set without it
    ...(same && (same !== 'None' || secure) ? { sameSite: same } : {}),
    ...(expires === null ? {} : { expires }),
  }
}

/** Where a profile's cookie database is: newer Chrome keeps it in `Network/`. */
function cookiesFile(chromeDir: string, folder: string): string | null {
  for (const rel of [join('Network', 'Cookies'), 'Cookies']) {
    const p = join(chromeDir, folder, rel)
    if (existsSync(p)) return p
  }
  return null
}

/** The profile's cookie rows (read from a copy in a folder of its own, removed after) and whether the database prefixes a host hash. */
export function readCookieRows(chromeDir: string, folder: string): { rows: CookieRow[]; hashed: boolean } {
  const src = cookiesFile(chromeDir, folder)
  if (!src) throw new Error('That Chrome profile has no cookie database.')
  const dir = mkdtempSync(join(tmpdir(), 'talos-cookies-'))
  try {
    const copy = join(dir, 'Cookies')
    copyFileSync(src, copy)
    for (const ext of ['-wal', '-shm', '-journal']) if (existsSync(src + ext)) copyFileSync(src + ext, copy + ext)
    const db = new Database(copy, { readonly: true })
    try {
      const version = db.query("SELECT value FROM meta WHERE key = 'version'").get() as {
        value?: string | number
      } | null
      const rows = db
        .query(
          'SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, has_expires, samesite FROM cookies',
        )
        .all() as CookieRow[]
      return { rows, hashed: Number(version?.value ?? 0) >= 24 }
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export type ImportResult = { imported: number; skipped: Partial<Record<SkipReason, number>> }

export type ImportDeps = {
  chromeDir: string
  /** The "Chrome Safe Storage" password (the keychain asks the owner). Rejects when it is refused. */
  keychainPassword: () => Promise<string>
  /** A connection to the panel's Chrome. */
  cdp: () => Promise<Cdp>
  /** Unix seconds now, for dropping cookies that have already ended. */
  nowSec: () => number
}

const BATCH = 100

/** Imports one profile's cookies into the panel browser. Throws a sentence for the owner when it cannot start; otherwise counts. */
export async function importChromeLogins(profile: string, d: ImportDeps): Promise<ImportResult> {
  if (!chromeProfiles(d.chromeDir).some((p) => p.folder === profile))
    throw new Error('That is not one of your Chrome profiles.')
  const { rows, hashed } = readCookieRows(d.chromeDir, profile)
  const key = deriveCookieKey(await d.keychainPassword())
  const skipped: ImportResult['skipped'] = {}
  const skip = (why: SkipReason) => {
    skipped[why] = (skipped[why] ?? 0) + 1
  }
  const cookies: CdpCookie[] = []
  for (const row of rows) {
    const value = openCookieValue(row, key, hashed)
    if (value === null) {
      skip('could not be decrypted')
      continue
    }
    const c = toCdpCookie(row, value)
    if (c.expires !== undefined && c.expires <= d.nowSec()) {
      skip('already expired')
      continue
    }
    cookies.push(c)
  }
  const cdp = await d.cdp()
  let imported = 0
  try {
    for (let i = 0; i < cookies.length; i += BATCH) {
      const batch = cookies.slice(i, i + BATCH)
      try {
        await cdp.send('Storage.setCookies', { cookies: batch })
        imported += batch.length
      } catch {
        // one the browser refuses fails its whole batch: they go one by one so only that one is left out
        for (const c of batch) {
          try {
            await cdp.send('Storage.setCookies', { cookies: [c] })
            imported++
          } catch {
            skip('not accepted by the panel browser')
          }
        }
      }
    }
  } finally {
    cdp.close()
  }
  return { imported, skipped }
}

/** "12 cookies imported; 3 skipped (1 already expired, 2 could not be decrypted)." */
export function importReport(r: ImportResult): string {
  const parts = Object.entries(r.skipped).filter(([, n]) => (n ?? 0) > 0)
  const total = parts.reduce((s, [, n]) => s + (n ?? 0), 0)
  const skipped = total === 0 ? '' : `; ${total} skipped (${parts.map(([why, n]) => `${n} ${why}`).join(', ')})`
  return `${r.imported} ${r.imported === 1 ? 'cookie' : 'cookies'} imported${skipped}.`
}
