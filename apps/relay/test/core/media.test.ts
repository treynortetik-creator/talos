// Media: upload, sniffing, sandbox headers, ranges, sha256 checks, encryption at rest, eviction and rehydrate (spec 5.4).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FRAME_LINK_TAG, injectFrameLinkScript, newId, PAGE_CSP, sha256Hex } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isInlineMime, opensWithPageTag, sniffMime } from '../../src/core/sniff.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch, kit, PNG } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const SESSION = { 'X-Test-Session': 'none', Origin: 'https://relay.example.com', 'X-Talos-CSRF': '1' }
const text = (s: string) => new TextEncoder().encode(s)

async function upload(r: TestRelay, bytes: Uint8Array, headers: Record<string, string> = {}) {
  return fetch(`${r.httpBase}/api/media`, {
    method: 'POST',
    body: bytes as BodyInit,
    headers: { ...SESSION, ...headers },
  })
}
const get = (r: TestRelay, path: string, headers: Record<string, string> = {}) =>
  fetch(`${r.httpBase}${path}`, { headers: { ...SESSION, ...headers } })

describe('media upload limits', () => {
  it('MEDIA_DAILY_MAX_MB is the 24-hour byte budget: over it is refused with 429, and the next day is clear', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c, env: { MEDIA_DAILY_MAX_MB: '1' } })
    const big = new Uint8Array(600 * 1024).fill(97)
    expect((await upload(relay, big, { 'content-type': 'text/plain' })).status).toBe(200)
    expect((await upload(relay, big, { 'content-type': 'text/plain' })).status).toBe(429)
    c.jump(25 * 3600_000) // a long jump: advance would replay every 5 s keep-alive ping on the way
    expect((await upload(relay, big, { 'content-type': 'text/plain' })).status).toBe(200)
  })

  it('accepts the upload at the advertised daily retry time', async () => {
    const c = fakeClock('2031-03-04T09:00:00.000Z')
    relay = await startTestRelay({ clock: c, env: { MEDIA_DAILY_MAX_MB: '1' } })
    const file = new Uint8Array(600 * 1024).fill(97)
    expect((await upload(relay, file)).status).toBe(200)
    const refused = await upload(relay, file)
    expect(refused.status).toBe(429)
    const seconds = Number(refused.headers.get('retry-after'))
    expect(seconds).toBe(86400)
    c.jump(seconds * 1000)
    const retry = await upload(relay, file)
    expect([retry.status, retry.headers.get('retry-after')]).toEqual([200, null])
  })
})

describe('media', () => {
  it('returns an image attachment for an AVIF photo', async () => {
    relay = await startTestRelay()
    // A 16 by 16 red still image encoded by ffmpeg with libaom-av1.
    const photo = Buffer.from(
      'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAdAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAQAAAAEAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAlbWRhdAoGGAz/2wCAMhMYAAAAUAAAAACpjmy2qrHGtoVA',
      'base64',
    )
    const res = await upload(relay, photo, { 'content-type': 'image/avif', 'x-talos-name': 'red.avif' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ kind: 'image', mime: 'image/avif' })
  })

  it('stores an upload and serves it back with the sandbox headers', async () => {
    relay = await startTestRelay()
    const res = await upload(relay, PNG, {
      'content-type': 'image/png',
      'x-talos-name': 'pixel.png',
      'x-talos-sha256': sha256Hex(PNG),
    })
    expect(res.status).toBe(200)
    const ref = (await res.json()) as {
      media_id: string
      kind: string
      mime: string
      size: number
      sha256: string
      name: string
    }
    expect(ref).toMatchObject({
      kind: 'image',
      mime: 'image/png',
      size: PNG.length,
      sha256: sha256Hex(PNG),
      name: 'pixel.png',
    })
    const got = await get(relay, `/media/${ref.media_id}`)
    expect(got.status).toBe(200)
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG)
    expect(got.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'",
    )
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    expect(got.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(got.headers.get('content-disposition')).toMatch(/^inline;/)
    expect(got.headers.get('accept-ranges')).toBe('bytes')
  })

  it('needs a session', async () => {
    relay = await startTestRelay()
    const res = await fetch(`${relay.httpBase}/api/media`, { method: 'POST', body: PNG as BodyInit })
    expect(res.status).toBe(401)
    const id = newId('md')
    const refused = await fetch(`${relay.httpBase}/media/${id}`)
    expect(refused.status).toBe(401)
    // an error answer is sandboxed too: nothing here can be turned into a page
    expect(refused.headers.get('content-security-policy')).toMatch(/^sandbox;/)
    expect(refused.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('keeps the media sandbox on raw PDF responses', async () => {
    relay = await startTestRelay()
    const res = await upload(relay, text('%PDF-1.4\n'), { 'x-talos-name': 'report.pdf' })
    const { media_id } = (await res.json()) as { media_id: string }
    const pdf = await get(relay, `/media/${media_id}`)
    expect(pdf.status).toBe(200)
    expect(pdf.headers.get('content-type')).toBe('application/pdf')
    expect(pdf.headers.get('content-disposition')).toMatch(/^inline;/)
    expect(pdf.headers.get('x-content-type-options')).toBe('nosniff')
    expect(pdf.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'",
    )
  })

  it('serves byte ranges with 206 and Content-Range, and 416 for an impossible one', async () => {
    relay = await startTestRelay()
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 251)
    // an MP4-looking header so it is stored as video (any type works for ranges)
    bytes.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
    const ref = (await (await upload(relay, bytes, { 'content-type': 'video/mp4' })).json()) as { media_id: string }
    const part = await get(relay, `/media/${ref.media_id}`, { range: 'bytes=100-199' })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 100-199/1000')
    expect(part.headers.get('content-length')).toBe('100')
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.subarray(100, 200))
    const open = await get(relay, `/media/${ref.media_id}`, { range: 'bytes=990-' })
    expect(open.headers.get('content-range')).toBe('bytes 990-999/1000')
    const suffix = await get(relay, `/media/${ref.media_id}`, { range: 'bytes=-10' })
    expect(suffix.headers.get('content-range')).toBe('bytes 990-999/1000')
    const bad = await get(relay, `/media/${ref.media_id}`, { range: 'bytes=5000-6000' })
    expect(bad.status).toBe(416)
    expect(bad.headers.get('content-range')).toBe('bytes */1000')
  })

  it('refuses an upload whose sha256 does not match (400) and one that is too large (413)', async () => {
    relay = await startTestRelay({ env: { MEDIA_MAX_MB: '1' } })
    const bad = await upload(relay, PNG, { 'x-talos-sha256': 'f'.repeat(64) })
    expect(bad.status).toBe(400)
    const big = await upload(relay, new Uint8Array(1024 * 1024 + 1), { 'content-type': 'application/octet-stream' })
    expect(big.status).toBe(413)
    const rows = relay.runtime.store.db.prepare('select count(*) n from core_media').get() as { n: number }
    expect(rows.n).toBe(0)
  })

  it('serves an SVG with a script as a sandboxed attachment', async () => {
    relay = await startTestRelay()
    const svg = text('<svg xmlns="http://www.w3.org/2000/svg"><script>document.title=document.cookie</script></svg>')
    const ref = (await (
      await upload(relay, svg, { 'content-type': 'image/svg+xml', 'x-talos-name': 'x.svg' })
    ).json()) as {
      media_id: string
      mime: string
    }
    expect(ref.mime).toBe('image/svg+xml')
    const got = await get(relay, `/media/${ref.media_id}`)
    expect(got.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(got.headers.get('content-security-policy')).toMatch(/^sandbox;/)
  })

  it('sniffs a .html upload that claims image/png as HTML and serves it as an attachment', async () => {
    relay = await startTestRelay()
    const html = text('<!doctype html><html><body><script>fetch("/api/me")</script></body></html>')
    const ref = (await (
      await upload(relay, html, { 'content-type': 'image/png', 'x-talos-name': 'cat.png' })
    ).json()) as { media_id: string; mime: string; kind: string }
    expect(ref.mime).toBe('text/html')
    expect(ref.kind).toBe('html')
    const got = await get(relay, `/media/${ref.media_id}`)
    expect(got.headers.get('content-type')).toContain('text/html')
    expect(got.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(got.headers.get('content-security-policy')).toMatch(/^sandbox;/)
  })

  it('serves HTML attachments only at /media/:id/page, in an opaque-origin sandbox', async () => {
    relay = await startTestRelay()
    const html = text('<!doctype html><title>Report</title><script>1+1</script>')
    const ref = (await (await upload(relay, html, { 'content-type': 'text/html' })).json()) as { media_id: string }
    const page = await get(relay, `/media/${ref.media_id}/page`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toBe(
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:",
    )
    expect(page.headers.get('content-type')).toContain('text/html')
    // The same referrer and powerful-feature headers as /media/:id/app: the card's Open in new tab loads this URL top-level.
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(page.headers.get('permissions-policy')).toBe(
      'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), fullscreen=()',
    )
    // links in it leave the frame: the listener comes right after the doctype
    expect(await page.text()).toBe('<!doctype html>' + FRAME_LINK_TAG + '<title>Report</title><script>1+1</script>')
    // the raw file is untouched
    expect(await (await get(relay, `/media/${ref.media_id}`)).text()).toBe(
      '<!doctype html><title>Report</title><script>1+1</script>',
    )
    const png = (await (await upload(relay, PNG, { 'content-type': 'image/png' })).json()) as { media_id: string }
    expect((await get(relay, `/media/${png.media_id}/page`)).status).toBe(404)
  })

  it('cleans the file name and never lets the uploader pick the stored type', async () => {
    relay = await startTestRelay()
    const ref = (await (
      await upload(relay, text('plain words'), {
        'content-type': 'application/pdf',
        'x-talos-name': encodeURIComponent('../../etc/pass"wd\n'),
      })
    ).json()) as { name: string; mime: string }
    expect(ref.name).toBe('passwd')
    expect(ref.mime).toBe('text/plain')
  })

  it('clips a long upload name at a whole Unicode character and serves it under the same name', async () => {
    relay = await startTestRelay()
    const prefix = 'a'.repeat(195)
    const res = await upload(relay, text('notes'), { 'x-talos-name': encodeURIComponent(`${prefix}🌱.txt`) })
    expect(res.status).toBe(200)
    const ref = (await res.json()) as { media_id: string; name: string }
    expect(ref.name).toBe(`${prefix}.txt`) // the stem is cut at a whole character, the extension stays
    const download = await get(relay, `/media/${ref.media_id}`)
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain(`filename*=UTF-8''${prefix}.txt`)
  })

  it('stores the bytes encrypted on the volume', async () => {
    relay = await startTestRelay()
    const secret = text('the meeting is at the old lighthouse, bring the blue folder')
    await upload(relay, secret, { 'content-type': 'text/plain' })
    const dir = join(relay.dir, 'media')
    const files = readdirSync(dir)
    expect(files).toHaveLength(1)
    const raw = readFileSync(join(dir, files[0] as string))
    expect(Buffer.from(raw).includes(Buffer.from('lighthouse'))).toBe(false)
  })

  it('rehydrates evicted media: 410, media.fetch to the bridge, signed PUT, media.ready, then 200 again', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const ref = (await (await upload(relay, PNG, { 'content-type': 'image/png' })).json()) as { media_id: string }
    // age past the buffer window with nobody connected; the hourly sweeper runs on the way
    c.jump(8 * 86_400_000)
    expect((await get(relay, `/media/${ref.media_id}`)).status).toBe(410)
    expect(readdirSync(join(relay.dir, 'media'))).toHaveLength(0)
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge().connect()
    app.send({ type: 'media.fetch', media_id: ref.media_id })
    await bridge.expectFrame('media.fetch', (f) => f.media_id === ref.media_id, { direction: 'in' })
    const put = await bridgeFetch(relay, 'PUT', `/bridge/media/${ref.media_id}`, PNG, {
      'content-type': 'image/png',
      'x-talos-sha256': sha256Hex(PNG),
    })
    expect(put.status).toBe(200)
    await app.expectFrame('media.ready', (f) => f.media_id === ref.media_id)
    expect((await get(relay, `/media/${ref.media_id}`)).status).toBe(200)
  })

  it.each([
    ['talos-v1-status.md', 'text/markdown', '# Status\n\nAll good.\n', 'text/plain'],
    ['data.json', 'application/json', '{"a":1}', 'application/json'],
    ['doc.pdf', 'application/pdf', '%PDF-1.4\n', 'application/pdf'],
  ])('a bridge upload of %s downloads under that name', async (name, claimed, body, mime) => {
    relay = await startTestRelay()
    const id = newId('md')
    const bytes = text(body)
    const put = await bridgeFetch(relay, 'PUT', `/bridge/media/${id}`, bytes, {
      'content-type': claimed,
      'x-talos-sha256': sha256Hex(bytes),
      'x-talos-name': encodeURIComponent(name),
    })
    expect(put.status).toBe(200)
    const got = await get(relay, `/media/${id}`)
    expect(got.headers.get('content-type')).toBe(mime)
    const cd = got.headers.get('content-disposition') ?? ''
    expect(cd).toContain(`filename="${name}"`)
    expect(cd).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`)
    if (!isInlineMime(mime)) expect(cd.startsWith('attachment;')).toBe(true)
  })

  it('media.fetch with no bridge answers mac_offline', async () => {
    relay = await startTestRelay()
    const app = await kit(relay).connectedApp()
    app.send({ type: 'media.fetch', media_id: newId('md') })
    expect((await app.expectFrame('error')).code).toBe('mac_offline')
  })

  it('an unknown id is 404', async () => {
    relay = await startTestRelay()
    expect((await get(relay, `/media/${newId('md')}`)).status).toBe(404)
    expect((await get(relay, '/media/not-an-id')).status).toBe(404)
  })
})

describe('bridge media routes', () => {
  it('PUT stores bytes (sha256 checked), GET returns an owner upload to the bridge; unsigned is 401', async () => {
    relay = await startTestRelay()
    const id = newId('md')
    const unsigned = await fetch(`${relay.httpBase}/bridge/media/${id}`, { method: 'PUT', body: PNG as BodyInit })
    expect(unsigned.status).toBe(401)
    const bad = await bridgeFetch(relay, 'PUT', `/bridge/media/${id}`, PNG, { 'x-talos-sha256': 'e'.repeat(64) })
    expect(bad.status).toBe(400)
    const ok = await bridgeFetch(relay, 'PUT', `/bridge/media/${id}`, PNG, {
      'content-type': 'image/png',
      'x-talos-name': 'agent.png',
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, media_id: id })
    const served = await get(relay, `/media/${id}`)
    expect(served.status).toBe(200)
    const up = (await (await upload(relay, PNG, { 'content-type': 'image/png' })).json()) as { media_id: string }
    const dl = await bridgeFetch(relay, 'GET', `/bridge/media/${up.media_id}`)
    expect(dl.status).toBe(200)
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PNG)
    expect(dl.headers.get('x-talos-sha256')).toBe(sha256Hex(PNG))
    expect((await bridgeFetch(relay, 'GET', `/bridge/media/${newId('md')}`)).status).toBe(404)
  })
})

describe('an HTML report the Mac sends', () => {
  const put = async (r: TestRelay, bytes: Uint8Array, name = 'brief.html') => {
    const id = newId('md')
    const res = await bridgeFetch(r, 'PUT', `/bridge/media/${id}`, bytes, {
      'content-type': 'text/html',
      'x-talos-sha256': sha256Hex(bytes),
      'x-talos-name': name,
    })
    expect(res.status).toBe(200)
    return id
  }
  const filler = `<style>.x{src:url(data:font/woff2;base64,${'A'.repeat(546 * 1024)})}</style><main>Report</main>`

  // a real page need not open with a tag the byte check knows
  it.each([
    ['a comment first', '<!-- built nightly -->\n<!doctype html><html><body>'],
    ['an XML prolog first', '<?xml version="1.0"?>\n<!DOCTYPE html><html><body>'],
    ['a main element first', '<main><h1>Report</h1></main>\n'],
  ])('546 KB with %s opens as a sandboxed page, its own bytes plus the link script', async (_name, head) => {
    relay = await startTestRelay()
    const bytes = text(head + filler)
    const id = await put(relay, bytes)
    const page = await get(relay, `/media/${id}/page`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toBe(PAGE_CSP)
    // the page's own bytes, with only the link script added (csp.ts)
    expect(sha256Hex(new Uint8Array(await page.arrayBuffer()))).toBe(sha256Hex(injectFrameLinkScript(bytes)))
    // the file itself is still a download, never shown in the app's own origin
    const raw = await get(relay, `/media/${id}`)
    expect(raw.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(raw.headers.get('content-security-policy')).toMatch(/^sandbox;/)
  })

  it('a known binary stays what it is, whatever the Mac calls it', async () => {
    relay = await startTestRelay()
    expect((await get(relay, `/media/${await put(relay, PNG)}/page`)).status).toBe(404)
  })

  it.each([['Windows-1252', Uint8Array.from([...text('<title>Caf'), 0xe9, ...text('</title><main>Report</main>')])]])(
    'a page in %s the Mac calls HTML still opens sandboxed',
    async (_name, bytes) => {
      relay = await startTestRelay()
      const page = await get(relay, `/media/${await put(relay, bytes)}/page`)
      expect(page.status).toBe(200)
      expect(page.headers.get('content-security-policy')).toBe(PAGE_CSP)
    },
  )

  it('keeps the original attachment readable if the replacement metadata write fails', async () => {
    relay = await startTestRelay()
    const id = newId('md')
    const put = (body: string) =>
      bridgeFetch(relay!, 'PUT', `/bridge/media/${id}`, text(body), {
        'content-type': 'text/plain',
        'x-talos-sha256': sha256Hex(text(body)),
      })
    expect((await put('original')).status).toBe(200)
    relay.runtime.store.db.exec(`CREATE TEMP TRIGGER fail_media BEFORE INSERT ON core_media
      BEGIN SELECT RAISE(ABORT, 'injected metadata failure'); END`)
    expect((await put('replacement')).status).toBe(500)
    const res = await get(relay, `/media/${id}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toBe(`"${sha256Hex(text('original'))}"`)
    expect(await res.text()).toBe('original')
  })

  it("the app's own upload cannot claim words into a page", async () => {
    relay = await startTestRelay()
    const ref = (await (
      await upload(relay, text('<!-- note --> plain words'), { 'content-type': 'text/html' })
    ).json()) as { media_id: string; mime: string }
    expect(ref.mime).toBe('text/plain')
    expect((await get(relay, `/media/${ref.media_id}/page`)).status).toBe(404)
  })

  it('opens a bridge HTML report saved with a UTF-16LE byte-order mark', async () => {
    relay = await startTestRelay()
    const id = newId('md')
    const bytes = Buffer.from('\uFEFF<title>Report</title>', 'utf16le')
    const res = await bridgeFetch(relay, 'PUT', `/bridge/media/${id}`, bytes, {
      'content-type': 'text/html',
      'x-talos-name': 'report.html',
      'x-talos-sha256': sha256Hex(bytes),
    })
    expect(res.status).toBe(200)
    const raw = await get(relay, `/media/${id}`)
    const page = await get(relay, `/media/${id}/page`)
    expect([raw.headers.get('content-type'), page.status]).toEqual(['text/html', 200])
  })
})

describe('sniffMime', () => {
  const cases: Array<[string, Uint8Array, string, string]> = [
    ['png', PNG, '', 'image/png'],
    ['jpeg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), '', 'image/jpeg'],
    ['gif', text('GIF89a....'), '', 'image/gif'],
    ['webp', text('RIFF\0\0\0\0WEBPVP8 '), '', 'image/webp'],
    ['pdf', text('%PDF-1.7\n'), '', 'application/pdf'],
    [
      'webm audio when claimed audio',
      Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0]),
      'audio/webm;codecs=opus',
      'audio/webm',
    ],
    ['webm video otherwise', Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0]), 'video/webm', 'video/webm'],
    ['m4a', text('\0\0\0\x1cftypM4A \0\0'), '', 'audio/mp4'],
    ['mp4', text('\0\0\0\x1cftypisom\0\0'), '', 'video/mp4'],
    ['svg', text('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png', 'image/svg+xml'],
    ['html', text('  <!DOCTYPE html><p>x'), 'image/png', 'text/html'],
    ['html fragment', text('<script>alert(1)</script>'), 'image/png', 'text/html'],
    ['json', text('{"a":1}'), 'image/png', 'application/json'],
    ['text', text('just words'), 'application/pdf', 'text/plain'],
    ['binary', Uint8Array.from([0, 1, 2, 3, 250, 251]), 'image/png', 'application/octet-stream'],
  ]
  for (const [name, bytes, claimed, want] of cases) {
    it(name, () => expect(sniffMime(bytes, claimed)).toBe(want))
  }
})

describe('range resume', () => {
  it('restarts a range download when the saved ETag belongs to the previous bytes', async () => {
    relay = await startTestRelay()
    const id = newId('md')
    const path = `/media/${id}`
    const put = (body: string) =>
      bridgeFetch(relay!, 'PUT', `/bridge${path}`, text(body), {
        'content-type': 'text/plain',
        'x-talos-sha256': sha256Hex(text(body)),
      })
    expect((await put('old note')).status).toBe(200)
    const oldTag = (await get(relay, path)).headers.get('etag')!
    expect((await put('new document')).status).toBe(200)
    const resumed = await get(relay, path, { range: 'bytes=4-', 'if-range': oldTag })
    expect(resumed.headers.get('etag')).not.toBe(oldTag)
    expect([resumed.status, await resumed.text()]).toEqual([200, 'new document'])
  })

  it('keeps the extension of an upload whose name is over 200 characters', async () => {
    relay = await startTestRelay()
    const name = `${'Quarterly board pack and appendix '.repeat(7).trim()}.docx`
    const res = await upload(relay, Uint8Array.from([0x50, 0x4b, 3, 4, 20, 0, 0, 0, 8, 0]), {
      'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'x-talos-name': encodeURIComponent(name),
    })
    expect(res.status).toBe(200)
    const ref = (await res.json()) as { name: string }
    expect(ref.name.length).toBeLessThanOrEqual(200)
    expect(ref.name.endsWith('.docx')).toBe(true)
  })

  it('an MP3 the owner attaches is audio, not a voice note; a recorded clip with a duration is a voice note', async () => {
    relay = await startTestRelay()
    const mp3 = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64])
    const res = await upload(relay, mp3, { 'content-type': 'audio/mpeg', 'x-talos-name': 'interview.mp3' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ mime: 'audio/mpeg', kind: 'audio' })
    const rec = await upload(relay, mp3, { 'content-type': 'audio/mpeg', 'x-talos-duration-ms': '1500' })
    expect(await rec.json()).toMatchObject({ kind: 'voice_note', duration_ms: 1500 })
  })
})

describe('a text file that shows a <script> sample', () => {
  const NOTE = '# Embedding the widget\n\nPaste this:\n\n```html\n<script src="widget.js"></script>\n```\n'
  const owner = (body: string, type: string | null, name = 'widget.md') =>
    upload(relay as TestRelay, text(body), {
      'content-type': type ?? 'text/html',
      ...(type ? { 'x-talos-file-type': type } : {}),
      'x-talos-name': name,
    })

  it('stays Markdown when the owner attaches it', async () => {
    relay = await startTestRelay()
    const res = await owner(NOTE, 'text/markdown')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ kind: 'file', mime: 'text/markdown' })
  })

  it('stays text when the agent sends it', async () => {
    relay = await startTestRelay()
    const id = newId('md')
    const bytes = text(NOTE)
    const put = await bridgeFetch(relay, 'PUT', `/bridge/media/${id}`, bytes, {
      'content-type': 'text/markdown',
      'x-talos-sha256': sha256Hex(bytes),
      'x-talos-name': 'widget.md',
    })
    expect(put.status).toBe(200)
    expect((await get(relay, `/media/${id}`)).headers.get('content-type')).toBe('text/plain')
  })

  it('a real page that does not open with a known tag is still HTML when nothing says it is text', async () => {
    relay = await startTestRelay()
    for (const page of [
      '<title>Weather</title><script type="module">1</script><div id="app">',
      '<!-- built by x --><!doctype html><html><head><script>1</script>',
      '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>1</script></html>',
    ]) {
      expect(await (await owner(page, null, 'page.html')).json()).toMatchObject({ kind: 'html', mime: 'text/html' })
    }
  })

  it('a document that opens with a page tag is HTML under any text label', async () => {
    relay = await startTestRelay()
    for (const page of ['<!doctype html><script>1</script>', '\uFEFF<div><script>1</script></div>'])
      expect(await (await owner(page, 'text/markdown')).json()).toMatchObject({ mime: 'text/html' })
  })

  it('sniffMime still calls a title-first page HTML', () => {
    expect(sniffMime(text('<title>Weather</title><script type="module">1</script><div id="app">'))).toBe('text/html')
    expect(opensWithPageTag(text('<title>Weather</title><script>1</script>'))).toBe(false)
    expect(opensWithPageTag(text('<div>x</div>'))).toBe(true)
  })
})
