// Replacing a stored media file (#1133 review): the row and the bytes it describes never split, a failed replacement keeps the
// old bytes with the old ETag, sha and app CSP, and a crash leaves nothing a reader can mistake for the new file.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { sha256Hex } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileMediaStore } from '../../src/core/media.ts'
import { newMediaId, SESSION, text } from '../apps/helpers.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

const spy = vi.hoisted(() => ({
  renameFails: false,
  utimesFails: false,
  fsyncFails: false,
  mediaDisk: '',
  chunk: vi.fn(),
}))
vi.mock('node:fs', async (orig) => {
  const a = await orig<typeof import('node:fs')>()
  return {
    ...a,
    readSync: (fd: number, buf: Buffer, offset: number, length: number) => {
      const n = a.readSync(fd, buf, offset, length, null)
      if (n > 16) spy.chunk(n)
      return n
    },
    renameSync: (...args: Parameters<typeof a.renameSync>) => {
      if (spy.renameFails) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
      // `mediaDisk` is a folder on a disk of its own: a rename into or out of it is refused, as the kernel does
      const onDisk = (p: unknown) => String(p).startsWith(spy.mediaDisk + sep)
      if (spy.mediaDisk && onDisk(args[0]) !== onDisk(args[1]))
        throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' })
      return a.renameSync(...args)
    },
    utimesSync: (...args: Parameters<typeof a.utimesSync>) => {
      if (spy.utimesFails) throw Object.assign(new Error('EPERM: operation not permitted, utime'), { code: 'EPERM' })
      return a.utimesSync(...args)
    },
    fsyncSync: (fd: number) => {
      if (spy.fsyncFails) throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC' })
      return a.fsyncSync(fd)
    },
  }
})

let relay: TestRelay | null = null
afterEach(async () => {
  Object.assign(spy, { renameFails: false, utimesFails: false, fsyncFails: false, mediaDisk: '' })
  spy.chunk.mockReset()
  await relay?.stop()
  relay = null
})

const mediaDir = (r: TestRelay) => join(r.dir, 'media')
/** What media/ holds beside the folder of parked blobs. */
const files = (r: TestRelay) =>
  readdirSync(mediaDir(r))
    .filter((f) => f !== 'orphans')
    .sort()
const putText = (r: TestRelay, id: string, s: string) =>
  bridgeFetch(r, 'PUT', `/bridge/media/${id}`, text(s), {
    'content-type': 'text/plain',
    'x-talos-sha256': sha256Hex(text(s)),
  })
const getMedia = (r: TestRelay, id: string) => fetch(`${r.httpBase}/media/${id}`, { headers: SESSION })
const sweep = (r: TestRelay, log?: never) =>
  new FileMediaStore(r.dir, r.runtime.store, r.relay.services.crypto, r.relay.services.clock, log)

it('HEAD checks one open file across replacement and rejects damaged bytes like GET and Range', async () => {
  relay = await startTestRelay()
  const { media } = relay.runtime
  const id = newMediaId()
  const save = (bytes: Uint8Array) => media.save({ id, bytes, name: 'movie', origin: 'bridge' })
  const { ref } = save(Buffer.alloc(512 * 1024))
  const url = `${relay.httpBase}/media/${id}`
  const head = () => fetch(url, { method: 'HEAD', headers: { ...SESSION, Connection: 'close' } })
  spy.chunk.mockImplementationOnce(() => save(text('replacement')))
  const res = await head()
  expect(res.headers.get('etag')).toBe(`"${ref.sha256}"`)
  expect(res.headers.get('content-length')).toBe(String(ref.size))
  expect(spy.chunk.mock.calls.length).toBeGreaterThan(1)
  expect(await (await getMedia(relay, id)).text()).toBe('replacement')

  const path = join(mediaDir(relay), files(relay)[0] as string)
  const blob = readFileSync(path)
  blob[12] = (blob[12] as number) ^ 1
  writeFileSync(path, blob)
  expect((await head()).status).toBe(410)
  expect((await getMedia(relay, id)).status).toBe(410)
  expect((await fetch(url, { headers: { ...SESSION, Range: 'bytes=0-1' } })).status).toBe(410)
})

describe('a failed replacement keeps the old bytes and the old row', () => {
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
    const media = sweep(relay)
    expect(files(relay)).toEqual(before)
    expect(new TextDecoder().decode(media.read(id)?.bytes)).toBe('original')
    expect((await getMedia(relay, id)).headers.get('etag')).toBe(`"${sha256Hex(text('original'))}"`)
  })
})

describe('the startup sweep keeps what it cannot be sure is garbage', () => {
  const orphanDir = (r: TestRelay) => join(mediaDir(r), 'orphans')
  /** Where builds before #2190 parked blobs. */
  const oldOrphanDir = (r: TestRelay) => join(r.dir, 'media-orphans')
  const quietLog = () => {
    const log = { warn() {}, info() {}, error() {}, debug() {}, child: () => log } as never
    return log
  }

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
  it.each([
    ['media/orphans/', orphanDir],
    ['the old media-orphans/', oldOrphanDir],
  ])(
    'a blob parked in %s: the only copy of a named one is never deleted, every other one goes after 14 days',
    async (_, dirOf) => {
      relay = await startTestRelay()
      const r = relay
      for (const s of states) {
        if (!s.named && s.inMedia && s.when === 'start') continue // the start parks the media/ copy again: tested below
        const id = newMediaId()
        await putText(r, id, 'bytes')
        const blob = files(r)[0] as string
        const bytes = readFileSync(join(mediaDir(r), blob))
        const store = sweep(r)
        mkdirSync(dirOf(r), { recursive: true })
        const parked = join(dirOf(r), blob)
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
    },
  )

  describe('media/ on a disk of its own (#2190)', () => {
    it('a copy across disks that fails keeps the only copy, leaves nothing half-written, and is tried again', async () => {
      relay = await startTestRelay()
      const id = newMediaId()
      await putText(relay, id, 'only copy')
      const blob = files(relay)[0] as string
      const store = sweep(relay, quietLog())
      mkdirSync(oldOrphanDir(relay))
      const parked = join(oldOrphanDir(relay), blob)
      writeFileSync(parked, readFileSync(join(mediaDir(relay), blob)))
      const old = new Date(Date.now() - 400 * DAY)
      utimesSync(parked, old, old)
      rmSync(join(mediaDir(relay), blob))
      spy.mediaDisk = mediaDir(relay)
      spy.fsyncFails = true
      store.sweepParked()
      spy.fsyncFails = false
      expect(files(relay)).toEqual([])
      expect(existsSync(parked)).toBe(true)
      store.sweepParked()
      expect(await (await getMedia(relay, id)).text()).toBe('only copy')
      expect(existsSync(parked)).toBe(false)
    })
  })
})
