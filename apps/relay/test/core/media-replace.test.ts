// Replacing a stored media file (#1133 review): the row and the bytes it describes never split, a failed replacement keeps the
// old bytes with the old ETag, sha and app CSP, and a crash leaves nothing a reader can mistake for the new file.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { sha256Hex } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  log: [] as string[],
}))
vi.mock('node:fs', async (orig) => {
  const a = await orig<typeof import('node:fs')>()
  return {
    ...a,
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
      spy.log.push('fsync')
      if (spy.fsyncFails) throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC' })
      return a.fsyncSync(fd)
    },
  }
})

let relay: TestRelay | null = null
beforeEach(() => {
  spy.renameFails = false
  spy.utimesFails = false
  spy.fsyncFails = false
  spy.mediaDisk = ''
  spy.log = []
})
afterEach(async () => {
  spy.renameFails = false
  spy.utimesFails = false
  spy.fsyncFails = false
  spy.mediaDisk = ''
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
})

describe('the startup sweep keeps what it cannot be sure is garbage', () => {
  const orphanDir = (r: TestRelay) => join(mediaDir(r), 'orphans')
  /** Where builds before #2190 parked blobs. */
  const oldOrphanDir = (r: TestRelay) => join(r.dir, 'media-orphans')
  const quietLog = (warn = vi.fn()) => {
    const log = { warn, info() {}, error() {}, debug() {}, child: () => log } as never
    return log
  }
  const sweep = (r: TestRelay, log?: never) =>
    new FileMediaStore(r.dir, r.runtime.store, r.relay.services.crypto, r.relay.services.clock, log)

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
      const warn = vi.fn()
      const store = sweep(relay, quietLog(warn))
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
      expect(warn).toHaveBeenCalledTimes(1)
      store.sweepParked()
      expect(await (await getMedia(relay, id)).text()).toBe('only copy')
      expect(existsSync(parked)).toBe(false)
    })
  })
})
