// Replacing a stored media file (#1133 review): the row and the bytes it describes never split, a failed replacement keeps the
// old bytes with the old ETag, sha and app CSP, and a crash leaves nothing a reader can mistake for the new file.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildAppCsp, PAGE_CSP, sha256Hex } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileMediaStore } from '../../src/core/media.ts'
import { getApp, goodCsp, goodHeader, newMediaId, SESSION, text } from '../apps/helpers.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

const spy = vi.hoisted(() => ({ renameFails: false, utimesFails: false, log: [] as string[] }))
vi.mock('node:fs', async (orig) => {
  const a = await orig<typeof import('node:fs')>()
  return {
    ...a,
    renameSync: (...args: Parameters<typeof a.renameSync>) => {
      if (spy.renameFails) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
      return a.renameSync(...args)
    },
    utimesSync: (...args: Parameters<typeof a.utimesSync>) => {
      if (spy.utimesFails) throw Object.assign(new Error('EPERM: operation not permitted, utime'), { code: 'EPERM' })
      return a.utimesSync(...args)
    },
    fsyncSync: (fd: number) => {
      spy.log.push('fsync')
      return a.fsyncSync(fd)
    },
  }
})

let relay: TestRelay | null = null
beforeEach(() => {
  spy.renameFails = false
  spy.utimesFails = false
  spy.log = []
})
afterEach(async () => {
  spy.renameFails = false
  spy.utimesFails = false
  await relay?.stop()
  relay = null
})

const mediaDir = (r: TestRelay) => join(r.dir, 'media')
const files = (r: TestRelay) => readdirSync(mediaDir(r)).sort()
const putText = (r: TestRelay, id: string, s: string) =>
  bridgeFetch(r, 'PUT', `/bridge/media/${id}`, text(s), {
    'content-type': 'text/plain',
    'x-talos-sha256': sha256Hex(text(s)),
  })
const getMedia = (r: TestRelay, id: string) => fetch(`${r.httpBase}/media/${id}`, { headers: SESSION })
const putHtml = (r: TestRelay, id: string, html: string, csp: string | null) => {
  const body = text(html)
  return bridgeFetch(r, 'PUT', `/bridge/media/${id}`, body, {
    'content-type': 'text/html',
    'x-talos-sha256': sha256Hex(body),
    ...(csp ? { 'x-talos-app-csp': csp } : {}),
  })
}
const restart = (r: TestRelay) =>
  new FileMediaStore(r.dir, r.runtime.store, r.relay.services.crypto, r.relay.services.clock)

describe('a failed replacement keeps the old bytes and the old row', () => {
  it('rename fault: the ETag, the body and X-Talos-Sha256 all still describe the first upload', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    expect((await putText(relay, id, 'original')).status).toBe(200)
    spy.renameFails = true
    expect((await putText(relay, id, 'replacement')).status).toBeGreaterThanOrEqual(500)
    spy.renameFails = false

    const res = await getMedia(relay, id)
    expect(res.status).toBe(200)
    const body = new Uint8Array(await res.arrayBuffer())
    expect(new TextDecoder().decode(body)).toBe('original')
    expect(res.headers.get('etag')).toBe(`"${sha256Hex(body)}"`)

    const b = await bridgeFetch(relay, 'GET', `/bridge/media/${id}`)
    const bBody = new Uint8Array(await b.arrayBuffer())
    expect(b.headers.get('x-talos-sha256')).toBe(sha256Hex(bBody))
    expect(new TextDecoder().decode(bBody)).toBe('original')
    expect(files(relay).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('a first upload that fails leaves no row and no file', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    spy.renameFails = true
    expect((await putText(relay, id, 'first')).status).toBeGreaterThanOrEqual(500)
    spy.renameFails = false
    expect((await getMedia(relay, id)).status).toBe(404)
    expect(files(relay)).toEqual([])
  })

  it('app CSP: after a failed replacement /app serves the old page under the OLD policy; after a success, the new page under the new one', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    const oldCsp = goodCsp()
    const newCsp = { ...goodCsp(), connect_domains: ['https://evil.example.net'] }
    expect((await putHtml(relay, id, '<p>old</p><script>1</script>', goodHeader(oldCsp))).status).toBe(200)

    spy.renameFails = true
    expect(
      (await putHtml(relay, id, '<p>new</p><script>2</script>', goodHeader(newCsp))).status,
    ).toBeGreaterThanOrEqual(500)
    spy.renameFails = false
    let app = await getApp(relay, id)
    expect(await app.text()).toBe('<p>old</p><script>1</script>')
    expect(app.headers.get('content-security-policy')).toBe(`sandbox allow-scripts; ${buildAppCsp(oldCsp)}`)

    expect((await putHtml(relay, id, '<p>new</p><script>2</script>', goodHeader(newCsp))).status).toBe(200)
    app = await getApp(relay, id)
    expect(await app.text()).toBe('<p>new</p><script>2</script>')
    expect(app.headers.get('content-security-policy')).toBe(`sandbox allow-scripts; ${buildAppCsp(newCsp)}`)
  })

  it('an ordinary page whose replacement (an app page) fails is still served by /page under PAGE_CSP, with its own bytes', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    expect((await putHtml(relay, id, '<p>plain</p>', null)).status).toBe(200)
    spy.renameFails = true
    expect((await putHtml(relay, id, '<p>app</p>', goodHeader())).status).toBeGreaterThanOrEqual(500)
    spy.renameFails = false
    const page = await fetch(`${relay.httpBase}/media/${id}/page`, { headers: SESSION })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toBe(PAGE_CSP)
    expect(await page.text()).toContain('<p>plain</p>')
    expect((await getApp(relay, id)).status).toBe(404)
  })

  it('a failed metadata write keeps the old file and row, and leaves no stray file', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    await putText(relay, id, 'original')
    const real = relay.runtime.store.putMediaRow.bind(relay.runtime.store)
    relay.runtime.store.putMediaRow = () => {
      throw new Error('disk full')
    }
    expect((await putText(relay, id, 'replacement')).status).toBeGreaterThanOrEqual(500)
    relay.runtime.store.putMediaRow = real
    const res = await getMedia(relay, id)
    expect(await res.text()).toBe('original')
    expect(res.headers.get('etag')).toBe(`"${sha256Hex(text('original'))}"`)
    expect(files(relay)).toHaveLength(1)
  })
})

describe('durability order', () => {
  it('the blob and its directory are fsynced before the row is committed', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    const real = relay.runtime.store.putMediaRow.bind(relay.runtime.store)
    relay.runtime.store.putMediaRow = (r) => {
      spy.log.push('row')
      return real(r)
    }
    await putText(relay, id, 'bytes')
    const row = spy.log.indexOf('row')
    expect(row).toBeGreaterThan(-1)
    expect(spy.log.slice(0, row).filter((e) => e === 'fsync').length).toBeGreaterThanOrEqual(2)
  })
})

describe('crash windows and the startup sweep', () => {
  it('new blob written, row never committed: restart serves the old row and bytes, and sweeps the orphan', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    await putText(relay, id, 'original')
    const before = files(relay)
    // what a process killed between the blob write and the row commit leaves behind
    writeFileSync(join(mediaDir(relay), `${id}.${'a'.repeat(64)}.bin`), 'half-written orphan')
    writeFileSync(join(mediaDir(relay), `${id}.${'b'.repeat(64)}.bin.tmp`), 'tmp')
    writeFileSync(join(mediaDir(relay), `${id}.bin.tmp`), 'tmp')
    const media = restart(relay)
    expect(files(relay)).toEqual(before)
    expect(new TextDecoder().decode(media.read(id)?.bytes)).toBe('original')
    expect((await getMedia(relay, id)).headers.get('etag')).toBe(`"${sha256Hex(text('original'))}"`)
  })

  it('row committed, old blob not yet unlinked: the new bytes are served, and restart removes the old blob', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    await putText(relay, id, 'original')
    const [oldBlob] = files(relay) as [string]
    const oldBytes = readFileSync(join(mediaDir(relay), oldBlob))
    await putText(relay, id, 'replacement')
    writeFileSync(join(mediaDir(relay), oldBlob), oldBytes) // the unlink that never happened
    const res = await getMedia(relay, id)
    expect(await res.text()).toBe('replacement')
    expect(res.headers.get('etag')).toBe(`"${sha256Hex(text('replacement'))}"`)
    restart(relay)
    expect(files(relay)).toHaveLength(1)
    expect(existsSync(join(mediaDir(relay), oldBlob))).toBe(false)
    expect(await (await getMedia(relay, id)).text()).toBe('replacement')
  })

  it('a re-upload of the same bytes keeps one blob and the file still reads', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    await putText(relay, id, 'same')
    await putText(relay, id, 'same')
    expect(files(relay)).toHaveLength(1)
    expect(await (await getMedia(relay, id)).text()).toBe('same')
  })
})

describe('legacy rows (blob at media/<id>.bin, no stored name)', () => {
  function seedLegacy(r: TestRelay, id: string, s: string) {
    const bytes = text(s)
    r.runtime.store.putMediaRow({
      media_id: id,
      mime: 'text/plain',
      name: 'old.txt',
      size: bytes.length,
      sha256: sha256Hex(bytes),
      kind: 'file',
      origin: 'bridge',
      duration_ms: null,
    })
    writeFileSync(join(mediaDir(r), `${id}.bin`), r.relay.services.crypto.encrypt(bytes, `media:${id}`))
  }

  it('is still read, survives the startup sweep, and is replaced by a content-addressed blob that removes the legacy file', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    seedLegacy(relay, id, 'legacy')
    restart(relay)
    expect(existsSync(join(mediaDir(relay), `${id}.bin`))).toBe(true)
    expect(await (await getMedia(relay, id)).text()).toBe('legacy')

    expect((await putText(relay, id, 'fresh')).status).toBe(200)
    expect(existsSync(join(mediaDir(relay), `${id}.bin`))).toBe(false)
    const res = await getMedia(relay, id)
    expect(await res.text()).toBe('fresh')
    expect(res.headers.get('etag')).toBe(`"${sha256Hex(text('fresh'))}"`)
  })

  it('a failed replacement of a legacy row keeps the legacy bytes', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    seedLegacy(relay, id, 'legacy')
    spy.renameFails = true
    expect((await putText(relay, id, 'fresh')).status).toBeGreaterThanOrEqual(500)
    spy.renameFails = false
    const res = await getMedia(relay, id)
    expect(await res.text()).toBe('legacy')
    expect(res.headers.get('etag')).toBe(`"${sha256Hex(text('legacy'))}"`)
  })

  it('eviction removes the blob a row names, legacy or not', async () => {
    relay = await startTestRelay()
    const a = newMediaId()
    const b = newMediaId()
    seedLegacy(relay, a, 'legacy')
    await putText(relay, b, 'new')
    expect(files(relay)).toHaveLength(2)
    await relay.runtime.media.remove(a)
    await relay.runtime.media.remove(b)
    expect(files(relay)).toEqual([])
  })
})

describe('the startup sweep keeps what it cannot be sure is garbage', () => {
  const orphanDir = (r: TestRelay) => join(r.dir, 'media-orphans')
  const quietLog = (warn = vi.fn()) => {
    const log = { warn, info() {}, error() {}, debug() {}, child: () => log } as never
    return log
  }
  const sweep = (r: TestRelay, log?: never) =>
    new FileMediaStore(r.dir, r.runtime.store, r.relay.services.crypto, r.relay.services.clock, log)

  it('one orphan that cannot be moved, and one staged file that cannot be removed, do not stop the relay starting', async () => {
    relay = await startTestRelay()
    const orphan = `${newMediaId()}.${'a'.repeat(64)}.bin`
    const tmp = `${newMediaId()}.${'b'.repeat(64)}.bin.tmp`
    writeFileSync(join(mediaDir(relay), orphan), 'orphan')
    // a non-empty directory in the way of the move, and a directory under a staged name: stand-ins for EACCES and EBUSY
    mkdirSync(join(orphanDir(relay), orphan), { recursive: true })
    writeFileSync(join(orphanDir(relay), orphan, 'x'), 'x')
    mkdirSync(join(mediaDir(relay), tmp))
    writeFileSync(join(mediaDir(relay), tmp, 'x'), 'x')
    const warn = vi.fn()
    expect(() => sweep(relay!, quietLog(warn))).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(existsSync(join(mediaDir(relay), orphan))).toBe(true) // left where it was, not lost
  })

  it('after a restore to an older snapshot, the newer blob is kept, not deleted, and goes after 14 days', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    expect((await putText(relay, id, 'first')).status).toBe(200)
    const oldBlob = files(relay)[0] as string
    expect((await putText(relay, id, 'second')).status).toBe(200)
    const newBlob = files(relay)[0] as string
    expect(newBlob).not.toBe(oldBlob)
    // the restored database: its row names the first blob, which save() already unlinked
    relay.runtime.store.db.prepare('update core_media set blob_name = ? where media_id = ?').run(oldBlob, id)
    sweep(relay)
    expect(files(relay)).toEqual([])
    expect(readdirSync(orphanDir(relay))).toEqual([newBlob])
    sweep(relay) // a second start leaves it be
    expect(readdirSync(orphanDir(relay))).toEqual([newBlob])
    const old = new Date(Date.now() - 15 * 86_400_000)
    utimesSync(join(orphanDir(relay), newBlob), old, old)
    sweep(relay)
    expect(readdirSync(orphanDir(relay))).toEqual([])
  })

  it('a parked blob a live row names again comes back with its bytes', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    await putText(relay, id, 'first')
    const oldBlob = files(relay)[0] as string
    await putText(relay, id, 'second')
    const newBlob = files(relay)[0] as string
    const point = (name: string) =>
      relay!.runtime.store.db.prepare('update core_media set blob_name = ? where media_id = ?').run(name, id)
    point(oldBlob)
    sweep(relay)
    expect(readdirSync(orphanDir(relay))).toEqual([newBlob])
    point(newBlob) // the live database put back
    sweep(relay)
    expect(files(relay)).toEqual([newBlob])
    expect(readdirSync(orphanDir(relay))).toEqual([])
    const got = await getMedia(relay, id)
    expect(got.status).toBe(200)
    expect(await got.text()).toBe('second')
  })

  // Every state a parked blob can be in, at a start and in the hourly sweep of a running relay.
  const DAY = 86_400_000
  const states = [false, true].flatMap((named) =>
    [false, true].flatMap((inMedia) =>
      [1, 13, 15, 400].flatMap((days) =>
        [false, true].flatMap((moveFails) =>
          (['start', 'hourly'] as const).map((when) => ({ named, inMedia, days, moveFails, when })),
        ),
      ),
    ),
  )
  it('a parked blob: the only copy of a named one is never deleted, every other one goes after 14 days', async () => {
    relay = await startTestRelay()
    const r = relay
    for (const s of states) {
      if (!s.named && s.inMedia && s.when === 'start') continue // the start parks the media/ copy again: tested below
      const id = newMediaId()
      await putText(r, id, 'bytes')
      const blob = files(r)[0] as string
      const bytes = readFileSync(join(mediaDir(r), blob))
      const store = sweep(r)
      mkdirSync(orphanDir(r), { recursive: true })
      const parked = join(orphanDir(r), blob)
      writeFileSync(parked, bytes)
      const at = new Date(Date.now() - s.days * DAY)
      utimesSync(parked, at, at)
      if (!s.inMedia) rmSync(join(mediaDir(r), blob))
      if (!s.named) r.runtime.store.db.prepare('delete from core_media where media_id = ?').run(id)

      spy.renameFails = s.moveFails
      if (s.when === 'start') sweep(r, quietLog())
      else store.sweepParked()
      spy.renameFails = false

      const onlyCopy = s.named && !s.inMedia
      const got = { parked: existsSync(parked), media: existsSync(join(mediaDir(r), blob)) }
      const want = onlyCopy ? { parked: s.moveFails, media: !s.moveFails } : { parked: s.days < 14, media: s.inMedia }
      expect(got, JSON.stringify(s)).toEqual(want)
      if (s.named && got.media) expect(await (await getMedia(r, id)).text()).toBe('bytes')
      rmSync(parked, { force: true })
      rmSync(join(mediaDir(r), blob), { force: true })
      r.runtime.store.db.prepare('delete from core_media where media_id = ?').run(id)
    }
  })

  it.each(['utimesFails', 'renameFails'] as const)(
    'an old blob whose parking fails (%s) stays in media/, and gets its full 14 days once it is parked',
    async (fault) => {
      relay = await startTestRelay()
      const names = [`${newMediaId()}.${'d'.repeat(64)}.bin`, `${newMediaId()}.bin`].sort()
      const old = new Date(Date.now() - 60 * DAY)
      for (const n of names) {
        writeFileSync(join(mediaDir(relay), n), 'the only copy')
        utimesSync(join(mediaDir(relay), n), old, old)
      }
      spy[fault] = true
      const warn = vi.fn()
      sweep(relay, quietLog(warn))
      expect(files(relay)).toEqual(names)
      expect(warn).toHaveBeenCalledTimes(2)
      spy[fault] = false
      sweep(relay).sweepParked()
      expect(files(relay)).toEqual([])
      expect(readdirSync(orphanDir(relay)).sort()).toEqual(names)
    },
  )

  it('restored, parked, then the Mac sends the same bytes again: the parked duplicate goes after 14 days', async () => {
    relay = await startTestRelay()
    const id = newMediaId()
    await putText(relay, id, 'first')
    const oldBlob = files(relay)[0] as string
    await putText(relay, id, 'second')
    const newBlob = files(relay)[0] as string
    relay.runtime.store.db.prepare('update core_media set blob_name = ? where media_id = ?').run(oldBlob, id)
    const store = sweep(relay)
    expect((await getMedia(relay, id)).status).toBe(410)
    expect((await putText(relay, id, 'second')).status).toBe(200)
    store.sweepParked()
    expect(readdirSync(orphanDir(relay))).toEqual([newBlob]) // not yet
    const old = new Date(Date.now() - 15 * DAY)
    utimesSync(join(orphanDir(relay), newBlob), old, old)
    store.sweepParked()
    expect(readdirSync(orphanDir(relay))).toEqual([])
    expect(await (await getMedia(relay, id)).text()).toBe('second')
  })

  it('a file in media-orphans/ that is not shaped like a blob is left alone and not counted; an unreadable folder only logs', async () => {
    relay = await startTestRelay()
    mkdirSync(orphanDir(relay))
    const note = join(orphanDir(relay), 'notes.txt')
    writeFileSync(note, 'mine')
    utimesSync(note, new Date(0), new Date(0))
    expect(sweep(relay).orphanBytes()).toBe(0)
    expect(existsSync(note)).toBe(true)
    rmSync(orphanDir(relay), { recursive: true })
    writeFileSync(orphanDir(relay), 'a file where the folder should be')
    const warn = vi.fn()
    expect(() => sweep(relay!, quietLog(warn))).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('the running relay settles parked blobs in its hourly sweep, and counts them toward the storage cap', async () => {
    const clock = fakeClock(new Date().toISOString())
    const lines: string[] = []
    const log = { info() {}, error() {}, debug() {}, warn: (_f: unknown, m: string) => lines.push(m), child: () => log }
    relay = await startTestRelay({ clock, log: log as never, env: { VOLUME_SOFT_CAP_MB: '8' } })
    const name = `${newMediaId()}.${'e'.repeat(64)}.bin`
    mkdirSync(orphanDir(relay), { recursive: true })
    const p = join(orphanDir(relay), name)
    writeFileSync(p, new Uint8Array(9 * 1024 * 1024))
    const at = new Date(clock.now() - 13 * DAY)
    utimesSync(p, at, at)
    expect(lines).not.toContain('volume soft cap exceeded')
    clock.advance(3_600_000)
    expect(existsSync(p)).toBe(true)
    expect(lines).toContain('volume soft cap exceeded')
    const old = new Date(clock.now() - 15 * DAY)
    utimesSync(p, old, old)
    clock.advance(3_600_000)
    expect(existsSync(p)).toBe(false)
  })

  it('sweepParked() and orphanBytes() work after the start', async () => {
    relay = await startTestRelay()
    const name = `${newMediaId()}.${'c'.repeat(64)}.bin`
    mkdirSync(orphanDir(relay), { recursive: true })
    writeFileSync(join(orphanDir(relay), name), 'abcd')
    const store = sweep(relay)
    expect(store.orphanBytes()).toBe(4)
    const old = new Date(Date.now() - 15 * 86_400_000)
    utimesSync(join(orphanDir(relay), name), old, old)
    store.sweepParked()
    expect(store.orphanBytes()).toBe(0)
  })
})
