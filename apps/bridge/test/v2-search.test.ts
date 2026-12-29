import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newId, newUlid, sha256Hex } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { type HistoryStore, openHistory } from '../src/history-store.ts'
import { FILE_BREAK, FileIndexer } from '../src/search/files.ts'
import { createSearchService } from '../src/search/install.ts'
import { ReadError } from '../src/v2-seams.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

let h: Harness | undefined
const stores: HistoryStore[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const s of stores.splice(0)) {
    try {
      s.close()
    } catch {}
  }
})
const mediaId = (n: number) => `md_${String(n).padStart(26, '0')}`
const msg = (over: Partial<MessageT> = {}): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author: 'owner',
  kind: 'text',
  text: 'hello',
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date().toISOString(),
  ...over,
})
const att = (name: string, over: Record<string, unknown> = {}) => ({
  media_id: newId('md'),
  kind: 'file' as const,
  role: 'attachment' as const,
  mime: 'text/markdown',
  name,
  size: 10,
  sha256: 'a'.repeat(64),
  ...over,
})
const open = () => {
  const s = openHistory(join(tempHome(), 'h.sqlite'))
  stores.push(s)
  return s
}
const F0 = { thread_ids: [], from: 'any', has_file: null, after: null, before: null } as const
const q = (text: string, over: Record<string, unknown> = {}) =>
  ({
    ...mkFrame('search.query'),
    request_id: newUlid(),
    q: text,
    filters: F0,
    sort: 'relevance',
    cursor: null,
    limit: 50,
    ...over,
  }) as unknown as FrameOf<'search.query'>
const ids = (r: { hits: Array<{ message_id: string }> }) => r.hits.map((x) => x.message_id)

// ---- isolation -------------------------------------------------------------------------------------------------

// ---- mixed versions (#1528 review R1-1): an older build next to this one shares history.sqlite -----------------------

describe('isolation: a message write never fails because of search', () => {
  test('msg_fts_v2 dropped behind our back, then a write: the message is stored, search_dirty_v2=1, reconcile rebuilds', async () => {
    const s = open()
    const svc = createSearchService(s)
    const a = msg({ text: 'alpha release' })
    s.addMessage(a)
    s.db.exec('DROP TABLE msg_fts_v2')
    const b = msg({ text: 'beta release' })
    expect(() => s.addMessage(b)).not.toThrow()
    expect(s.page({ thread_id: 'general', limit: 10 }).messages.map((m) => m.id)).toEqual([a.id, b.id])
    expect(s.kvGet('search_dirty_v2')).toBe('1')
    expect((await svc.query(q('release')).catch((e: ReadError) => e)) instanceof ReadError).toBe(true) // table gone
    while (svc.tick());
    expect(s.kvGet('search_dirty_v2')).toBeUndefined()
    expect(ids(await svc.query(q('release')))).toEqual(expect.arrayContaining([a.id, b.id]))
  })
})

describe('probe and features', () => {
  test('a bad signature is sig_invalid and returns no results', async () => {
    h = await startHarness()
    h.bridge.ctx.store.addMessage(msg({ text: 'secret launch plan' }))
    const f = { ...q('launch'), device_id: h.app.device.deviceId, osig: 'A'.repeat(86) }
    h.relay.sendToBridge(f as never, { durable: false })
    const err = await h.relay.expectFrame('error', (r) => r.ref === f.id, { direction: 'from_bridge' })
    expect(err.code).toBe('sig_invalid')
    expect(h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'search.results')).toHaveLength(
      0,
    )
  })
})

describe('file contents (P1)', () => {
  const setup = () => {
    const home = tempHome()
    const media = join(home, 'media')
    mkdirSync(media, { recursive: true })
    const s = openHistory(join(home, 'h.sqlite'))
    stores.push(s)
    const svc = createSearchService(s, { mediaDir: media, budgetMs: 30_000 })
    const put = (n: number, name: string, body: string | Buffer, over: Record<string, unknown> = {}) => {
      const path = join(media, `${mediaId(n)}${name.slice(name.lastIndexOf('.'))}`)
      writeFileSync(path, body)
      writeFileSync(join(media, `${mediaId(n)}.json`), JSON.stringify({ path }))
      return att(name, { media_id: mediaId(n), size: Buffer.byteLength(body), sha256: sha256Hex(body), ...over })
    }
    return { home, media, s, svc, put }
  }

  test('two batches append only verified files, even across a share edit and a rebuild', async () => {
    const { s, svc, put, media } = setup()
    const bodies = Array.from({ length: 30 }, (_, i) => `start${i} end${i}`)
    bodies[0] = ''
    const attachments = bodies.map((body, i) => put(i, 'notes.md', body))
    attachments[5].sha256 = '0'.repeat(64)
    const m = msg({ attachments })
    s.addMessage(m)
    const files = new FileIndexer(s, media)
    const read = files['read'].bind(files)
    const row = () => s.db.query('SELECT files, share_files FROM msg_fts_v2').get()
    const wipe = () => {
      s.kvSet('search_dirty_v2', '1')
      svc.tick()
    }
    let rebuilding = false
    files['read'] = (id, want) => {
      const text = read(id, want)
      if (id === mediaId(19)) {
        expect(row()).toEqual({ files: '', share_files: '' })
        if (rebuilding) wipe()
        else s.addMessage({ ...m, share_content: { title: 'Music' } })
      }
      return text
    }
    expect(files.tick()).toBe(true)
    expect(files.tick()).toBe(false)
    const expected = bodies.filter((_, i) => i !== 0 && i !== 5).join(`\n${FILE_BREAK}\n`)
    expect(row()).toEqual({ files: '', share_files: expected })
    expect(ids(await svc.query(q('"end19 start20"')))).toEqual([])
    expect((await svc.query(q('end29'))).hits[0]?.match_in).toBe('attachment_text')
    s.addMessage({ ...m, text: 'edited caption' })
    expect(row()).toEqual({ files: expected, share_files: '' })
    rebuilding = true
    wipe()
    files.tick()
    expect(row()).toEqual({ files: '', share_files: '' })
  })

  test('attachments outside the media folder are never indexed, even through a symlink', async () => {
    const { home, s, svc } = setup()
    const outside = join(home, 'elsewhere.txt')
    writeFileSync(outside, 'outsideword lives here')
    const outsideRef = att('elsewhere.txt', {
      media_id: mediaId(5),
      size: 22,
      sha256: sha256Hex('outsideword lives here'),
      mime: 'text/plain',
    })
    writeFileSync(join(home, 'media', `${mediaId(5)}.json`), JSON.stringify({ path: outside }))
    const link = join(home, 'media', 'link.txt')
    symlinkSync(outside, link)
    writeFileSync(join(home, 'media', `${mediaId(6)}.json`), JSON.stringify({ path: link }))
    const linkRef = att('link.txt', {
      media_id: mediaId(6),
      size: 22,
      sha256: sha256Hex('outsideword lives here'),
      mime: 'text/plain',
    })
    const m = msg({
      kind: 'file',
      text: '',
      attachments: [outsideRef, linkRef],
    })
    s.addMessage(m)
    while (svc.tickFiles());
    expect(ids(await svc.query(q('outsideword')))).toEqual([]) // outside the media folder, even via a symlink
  })

  test('owner search finds the signed note but excludes the shared file', async () => {
    const { svc, s, put } = setup()
    const signed = msg({
      text: 'Practice tonight',
      share_content: { title: 'Lessons' },
      attachments: [put(3, 'oboe-reeds.md', 'cane scraping')],
    })
    s.addMessage(signed)
    svc.tickFiles()
    const owner = { filters: { ...F0, from: 'owner' } }
    for (const term of ['oboe', 'scraping']) {
      expect(ids(await svc.query(q(term)))).toEqual([signed.id])
      expect(ids(await svc.query(q(term, owner)))).toEqual([])
    }
    expect(ids(await svc.query(q('practice', owner)))).toEqual([signed.id])
  })
})
