// Which file in media/ holds a media row's bytes (migration 0027). Reads only plain columns, so it needs no key.

import type { AppCspT } from '@talos-app/protocol'
import type Database from 'better-sqlite3'

export type MediaRow = {
  media_id: string
  mime: string
  name: string
  size: number
  sha256: string
  kind: string
  origin: 'app' | 'bridge'
  duration_ms: number | null
  evicted: number
  created_at: number
  /** The approved CSP of an MCP app page (AP2); null for every other file, and for a stored value that no longer parses. */
  app_csp: AppCspT | null
  app_csp_bad?: true // a policy is stored but will not open or parse: still an app page, never served under PAGE_CSP
  blob_name: string | null // the file in media/ holding the bytes (migration 0027); null = legacy, media/<id>.bin
}

/** The blob file a row names: undefined = no row, null = a legacy row (its blob is media/<id>.bin). */
export function mediaBlobName(db: Database.Database, id: string): string | null | undefined {
  const row = db.prepare('select blob_name from core_media where media_id = ?').get(id) as
    | { blob_name: string | null }
    | undefined
  return row ? row.blob_name : undefined
}

/** Uploads past the buffer (made before `cutoff`) whose bytes the sweep removes; `keep` = media ids a queued frame still needs. */
export function expiredMedia(db: Database.Database, cutoff: number, keep: readonly string[]): string[] {
  const rows = db
    .prepare(
      'select media_id from core_media where created_at < ? and evicted = 0 and media_id not in (select value from json_each(?))',
    )
    .all(cutoff, JSON.stringify(keep)) as Array<{ media_id: string }>
  return rows.map((r) => r.media_id)
}

/** Every blob file name a live (not evicted) row points at, for the startup sweep. */
export function liveMediaBlobs(db: Database.Database): Set<string> {
  const rows = db.prepare('select media_id, blob_name from core_media where evicted = 0').all() as Array<{
    media_id: string
    blob_name: string | null
  }>
  return new Set(rows.map((r) => r.blob_name ?? `${r.media_id}.bin`))
}
