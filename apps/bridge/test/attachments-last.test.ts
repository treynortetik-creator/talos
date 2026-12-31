// D4: an attachment must outlive the file the agent named. `upload` keeps its own copy in the media folder, `media.fetch`
// re-uploads from it after the agent's temp file is gone, and retention follows the history window, not 7 days.
import { describe, expect, test } from 'bun:test'
import { readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '../src/config.ts'
import { MediaStore } from '../src/media.ts'
import { uploadAll } from '../src/tools/send.ts'
import { pruneTtsFiles } from '../src/tts.ts'
import { tempHome } from './helpers.ts'

const DAY = 24 * 3600_000

function setup(writeCopy?: (path: string, bytes: Uint8Array, mode: number) => void) {
  const base = realpathSync(tempHome('talos-last-'))
  const p = paths(join(base, 'home'))
  const sent: { id: string; bytes: Uint8Array }[] = []
  const warnings = { msgs: [] as string[], log: { warn: (m: string) => void warnings.msgs.push(m) } as never }
  const http = { putMedia: async (id: string, bytes: Uint8Array) => void sent.push({ id, bytes }) }
  const store = new MediaStore(p, http as never, warnings.log, writeCopy)
  return { base, p, store, sent, warnings, http }
}

test('a reply uploads three files at once, tries a failed one again alone and keeps their order', async () => {
  const { base, store, http } = setup()
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt']
  const files = names.map((name) => join(base, name))
  for (const file of files) writeFileSync(file, 'report')
  const first = Promise.withResolvers<void>()
  let started = 0
  http.putMedia = async () => {
    if (++started === 1) await first.promise
    if (started === 2) throw new Error('timed out')
  }
  const pending = uploadAll({ media: store } as never, files)
  expect(started).toBe(3)
  first.resolve()
  expect((await pending).map((ref) => ref.name)).toEqual(names)
  expect(started).toBe(5)
})

describe('upload keeps its own copy', () => {
  test('a private copy can be re-uploaded by media.fetch after the temp file is deleted', async () => {
    const { base, p, store, sent } = setup()
    const tmp = join(base, 'report.csv')
    writeFileSync(tmp, 'a,b\n1,2\n')
    const ref = await store.upload(tmp)
    sent.length = 0
    rmSync(tmp) // the agent's temp dir is cleaned long before day 7
    expect(await store.rehydrate(ref.media_id)).toBe(true)
    expect(sent).toHaveLength(1)
    expect(Buffer.from(sent[0]?.bytes ?? []).toString()).toBe('a,b\n1,2\n')
    const f = readdirSync(p.media).find((n) => n.startsWith('up-') && n.endsWith('.csv')) as string
    expect(statSync(join(p.media, f)).mode & 0o777).toBe(0o600)
  })
})

describe('the kept copy is best effort', () => {
  test('a full disk while copying does not turn a delivered send into a failure; the sidecar keeps the original path', async () => {
    const { base, store, sent, warnings } = setup(() => {
      throw new Error('ENOSPC')
    })
    const tmp = join(base, 'big.zip')
    writeFileSync(tmp, 'zipzip')
    const ref = await store.upload(tmp) // must not throw: the relay already has the bytes
    expect(sent).toHaveLength(1)
    expect(warnings.msgs).toEqual(['kept copy not written'])
    sent.length = 0
    expect(await store.rehydrate(ref.media_id)).toBe(true) // still works while the original is there
  })
})

describe('retention follows the history window', () => {
  const age = (path: string, days: number) => {
    const t = new Date(Date.now() - days * DAY)
    utimesSync(path, t, t)
  }
  test('8-day-old audio and upload copies survive a 90-day window; 100-day-old ones go; other files stay', () => {
    const dir = tempHome()
    for (const f of ['tts-8.m4a', 'up-8.zip', 'tts-100.m4a', 'up-100.zip', 'md_download.png'])
      writeFileSync(join(dir, f), 'x')
    age(join(dir, 'tts-8.m4a'), 8)
    age(join(dir, 'up-8.zip'), 8)
    age(join(dir, 'tts-100.m4a'), 100)
    age(join(dir, 'up-100.zip'), 100)
    age(join(dir, 'md_download.png'), 100)
    expect(pruneTtsFiles(dir, Date.now(), Number.POSITIVE_INFINITY)).toBe(0) // kept for good
    expect(pruneTtsFiles(dir, Date.now(), 90 * DAY)).toBe(2)
    expect(readdirSync(dir).sort()).toEqual(['md_download.png', 'tts-8.m4a', 'up-8.zip'])
  })
})
