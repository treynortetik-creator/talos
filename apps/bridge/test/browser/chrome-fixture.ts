// A stand-in for the owner's Chrome folder, for the tests of the cookie import: Local State and one profile's cookie database,
// its values sealed the way Chrome seals them with a test password.

import { Database } from 'bun:sqlite'
import { afterAll } from 'bun:test'
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const PASSWORD = 'test-safe-storage-password'
export const KEY = pbkdf2Sync(PASSWORD, 'saltysalt', 1003, 16, 'sha1')
export const NOW_SEC = 1_800_000_000
/** Chrome's microseconds since 1601 for a Unix second. */
export const utc = (sec: number) => (sec + 11_644_473_600) * 1e6

export const seal = (host: string, value: string, hashed: boolean, key: Buffer = KEY): Buffer => {
  const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  const plain = Buffer.concat([
    hashed ? createHash('sha256').update(host).digest() : Buffer.alloc(0),
    Buffer.from(value),
  ])
  return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()])
}

export type Fixture = {
  host: string
  name: string
  value?: string
  path?: string
  expires?: number | null // unix seconds; null = a session cookie
  secure?: boolean
  httpOnly?: boolean
  samesite?: number
  raw?: Buffer // overrides the sealed value
  plain?: string // a value stored in the clear
}

const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** A Chrome folder with Local State and one profile's cookie database. */
export function chromeDir(opts: {
  version: number
  cookies: Fixture[]
  profiles?: Record<string, { name: string; active_time?: number }>
  network?: boolean
}) {
  const root = mkdtempSync(join(tmpdir(), 'talos-import-test-'))
  roots.push(root)
  const profiles = opts.profiles ?? { Default: { name: 'Alex' }, 'Profile 1': { name: 'Work' } }
  writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: profiles } }))
  const dir = join(root, 'Default', opts.network === false ? '' : 'Network')
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, 'Cookies'))
  db.exec('CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)')
  db.exec(`INSERT INTO meta VALUES ('version', '${opts.version}')`)
  db.exec(`CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
    expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER)`)
  const ins = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const hashed = opts.version >= 24
  for (const c of opts.cookies) {
    const expires = c.expires === undefined ? NOW_SEC + 86_400 : c.expires
    ins.run(
      c.host,
      c.name,
      c.plain ?? '',
      c.plain !== undefined ? Buffer.alloc(0) : (c.raw ?? seal(c.host, c.value ?? '', hashed)),
      c.path ?? '/',
      expires === null ? 0 : utc(expires),
      c.secure ? 1 : 0,
      c.httpOnly ? 1 : 0,
      expires === null ? 0 : 1,
      c.samesite ?? -1,
    )
  }
  db.close()
  return root
}
