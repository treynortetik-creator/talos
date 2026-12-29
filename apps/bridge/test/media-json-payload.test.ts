// BSVC-1: a .json attachment and its metadata sidecar were both written to media/<id>.json, so the sidecar replaced the
// attachment. A .json payload is now stored as <id>.data.json; the sidecar keeps <id>.json.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AttachmentRefT, newId, sha256Hex } from '@talos-app/protocol'
import { paths } from '../src/config.ts'
import { MediaStore } from '../src/media.ts'
import type { RelayHttp } from '../src/relay-http.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const BYTES = new TextEncoder().encode('{"a":1}')

function store() {
  const home = mkdtempSync(join(tmpdir(), 'media-json-'))
  dirs.push(home)
  const p = paths(home)
  const puts: Array<{ id: string; bytes: Uint8Array; sha: string }> = []
  const http = {
    getMedia: async () => BYTES,
    putMedia: async (id: string, bytes: Uint8Array, sha: string) => {
      puts.push({ id, bytes, sha })
    },
  } as unknown as RelayHttp
  return { media: new MediaStore(p, http), p, puts }
}

const refOf = (name: string, mime: string): AttachmentRefT => ({
  media_id: newId('md'),
  kind: 'file',
  role: 'attachment',
  mime,
  name,
  size: BYTES.length,
  sha256: sha256Hex(BYTES),
})

describe('a .json attachment keeps its own file', () => {
  test('(c) rehydrate passes its sha check and re-uploads the attached bytes', async () => {
    const { media, puts } = store()
    const ref = refOf('x.json', 'application/json')
    await media.download(ref)
    expect(await media.rehydrate(ref.media_id)).toBe(true)
    expect(puts[0]?.bytes).toEqual(BYTES)
  })
})
