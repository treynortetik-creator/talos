// Replacing a stored media file (#1133 review): the row and the bytes it describes never split, a failed replacement keeps the
// old bytes with the old ETag, sha and app CSP, and a crash leaves nothing a reader can mistake for the new file.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildAppCsp, PAGE_CSP, sha256Hex } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileMediaStore } from '../../src/core/media.ts'
import { getApp, goodCsp, goodHeader, newMediaId, SESSION, text } from '../apps/helpers.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

const spy = vi.hoisted(() => ({ renameFails: false, log: [] as string[] }))
vi.mock('node:fs', async (orig) => {
  const a = await orig<typeof import('node:fs')>()
  return {
    ...a,
    renameSync: (...args: Parameters<typeof a.renameSync>) => {
      if (spy.renameFails) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
      return a.renameSync(...args)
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
  spy.log = []
})
afterEach(async () => {
  spy.renameFails = false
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
