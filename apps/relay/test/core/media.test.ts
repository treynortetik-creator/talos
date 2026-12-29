// Media: upload, sniffing, sandbox headers, ranges, sha256 checks, encryption at rest, eviction and rehydrate (spec 5.4).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AttachmentRefT, FRAME_LINK_TAG, newId, sha256Hex } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

describe('media', () => {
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
    const res = await upload(relay, svg, { 'content-type': 'image/svg+xml', 'x-talos-name': 'x.svg' })
    const ref = (await res.json()) as AttachmentRefT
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
    expect(await page.text()).toBe(`<!doctype html>${FRAME_LINK_TAG}<title>Report</title><script>1+1</script>`)
    // the raw file is untouched
    expect(await (await get(relay, `/media/${ref.media_id}`)).text()).toBe(
      '<!doctype html><title>Report</title><script>1+1</script>',
    )
    const png = (await (await upload(relay, PNG, { 'content-type': 'image/png' })).json()) as { media_id: string }
    expect((await get(relay, `/media/${png.media_id}/page`)).status).toBe(404)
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
    // a device that already holds the bytes gets none, only on a plain GET, and still hears when the file is gone
    const held = { 'If-None-Match': `W/"${sha256Hex(PNG)}"` }
    const path = `/media/${ref.media_id}`
    const same = await get(relay, path, held)
    expect(`${same.status} ${same.headers.get('content-security-policy')}`).toMatch(/^304 sandbox;/)
    expect((await get(relay, path, { ...held, Range: 'bytes=0-3' })).status).toBe(206)
    expect((await fetch(relay.httpBase + path, { method: 'HEAD', headers: { ...SESSION, ...held } })).status).toBe(200)
    expect((await fetch(relay.httpBase + path, { headers: held })).status).toBe(401)
    // age past the buffer window with nobody connected; the hourly sweeper runs on the way
    c.jump(8 * 86_400_000)
    expect((await get(relay, path, held)).status).toBe(410)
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
