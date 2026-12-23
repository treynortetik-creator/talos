// Reads media rows: one with its sealed parts opened (the name, and an app page's policy), and the sums the limits use.
import { AppCsp } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import type { CryptoService } from '../services.ts'
import { openJson } from './crypto.ts'
import type { MediaRow } from './media-blobs.ts'

export function readMediaRow(db: Database.Database, crypto: CryptoService, id: string): MediaRow | undefined {
  const row = db.prepare('select * from core_media where media_id = ?').get(id) as
    | (Omit<MediaRow, 'name' | 'app_csp'> & { name: Buffer; app_csp: Buffer | null })
    | undefined
  if (!row) return undefined
  return {
    ...row,
    name: openJson<string>(crypto, row.name, `core_media:${id}`),
    ...openAppCsp(crypto, id, row.app_csp),
  }
}

/** Fails closed: a value that will not open or no longer passes the strict schema has no policy and is marked bad. */
function openAppCsp(crypto: CryptoService, id: string, blob: Buffer | null): Pick<MediaRow, 'app_csp' | 'app_csp_bad'> {
  if (!blob) return { app_csp: null }
  try {
    const parsed = AppCsp.safeParse(openJson<unknown>(crypto, blob, `core_media_csp:${id}`))
    if (parsed.success) return { app_csp: parsed.data }
  } catch {}
  return { app_csp: null, app_csp_bad: true }
}

/** The bytes the owner's devices uploaded after `since`. */
export function uploadedBytesSince(db: Database.Database, since: number): number {
  const q = db.prepare("select coalesce(sum(size), 0) s from core_media where origin = 'app' and created_at > ?")
  return (q.get(since) as { s: number }).s
}

/** The bytes of every file still kept. */
export function totalMediaBytes(db: Database.Database): number {
  return (db.prepare('select coalesce(sum(size), 0) s from core_media where evicted = 0').get() as { s: number }).s
}
