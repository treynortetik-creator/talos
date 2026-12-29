// Static web serving, security headers, health, encryption at rest, retention, headless posts, push routes.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import { appCsp, newUlid, signBridgeHttp } from '@talos-app/protocol'
import { fakeClock, mkFrame, sleep } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { macDiskImage } from '../../src/core/mac-download.ts'
import { type FileAsk, fileResponse } from '../../src/core/static-files.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch, kit, PNG, sub } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const SESSION = { 'X-Test-Session': 'none', Origin: 'https://relay.example.com', 'X-Talos-CSRF': '1' }

function webDir() {
  const dir = mkdtempSync(join(tmpdir(), 'talos-web-'))
  mkdirSync(join(dir, 'assets'))
  const html = '<!doctype html><title>Talos</title><script type="module" src="/assets/app.js"></script>'
  writeFileSync(join(dir, 'index.html'), html)
  const js = 'console.log(1)'
  writeFileSync(join(dir, 'assets', 'app.js'), js)
  writeFileSync(join(dir, 'assets', 'app.js.br'), brotliCompressSync(js))
  writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("fetch",()=>{})')
  writeFileSync(join(dir, 'manifest.webmanifest'), '{"name":"Talos"}')
  return dir
}

describe('security headers and static serving', () => {
  it('validates each encoding separately and serves ranges from the original', async () => {
    const dir = webDir()
    const file = join(dir, 'sw.js')
    const raw = readFileSync(file)
    const get = (ask: FileAsk = {}) => fileResponse(dir, '/sw.js', ask) as Response
    writeFileSync(`${file}.gz`, gzipSync(raw))
    const gzip = get({ acceptEncoding: 'br, gzip' })
    writeFileSync(`${file}.br`, brotliCompressSync(raw))
    const br = get({ acceptEncoding: 'gzip, br' })
    const plain = get()
    expect(gzip.headers.get('content-encoding')).toBe('gzip')
    expect(br.headers.get('content-encoding')).toBe('br')
    for (const r of [plain, gzip, br]) expect(r.headers.get('vary')).toBe('Accept-Encoding')
    expect(gunzipSync(await gzip.arrayBuffer())).toEqual(raw)
    expect(brotliDecompressSync(await br.arrayBuffer())).toEqual(raw)
    expect(await plain.text()).toBe(raw.toString())
    expect(get({ acceptEncoding: 'br;q=0, gzip;q=0' }).headers.has('content-encoding')).toBe(false)
    const tag = br.headers.get('etag') as string
    const cached = get({ acceptEncoding: 'br', ifNoneMatch: tag })
    expect(cached.status).toBe(304)
    expect(cached.headers.get('vary')).toBe('Accept-Encoding')
    expect(get({ acceptEncoding: 'gzip', ifNoneMatch: tag }).status).toBe(200)
    const range = { range: 'bytes=0-3', acceptEncoding: 'br' }
    expect(get({ ...range, ifRange: tag }).status).toBe(200)
    const part = get({ ...range, ifRange: plain.headers.get('etag') as string })
    expect(part.status).toBe(206)
    expect(await part.text()).toBe('self')
  })

  it('serves security headers, the exact CSP and compressed assets, with app fallback only for page routes', async () => {
    relay = await startTestRelay({ webDir: webDir() })
    const res = await fetch(`${relay.httpBase}/`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const h = (k: string) => res.headers.get(k)
    expect(h('content-security-policy')).toBe(appCsp('https://relay.example.com')) // word for word: csp.test.ts
    expect(h('strict-transport-security')).toBe('max-age=63072000')
    expect(h('x-content-type-options')).toBe('nosniff')
    expect(h('referrer-policy')).toBe('no-referrer')
    expect(h('permissions-policy')).toBe('microphone=(), camera=(), geolocation=(), payment=()')
    expect(h('cross-origin-opener-policy')).toBe('same-origin')
    expect(h('cross-origin-resource-policy')).toBe('same-origin')

    const dir = webDir()
    writeFileSync(
      join(dir, 'index.html'),
      '<title>Talos</title><script type="importmap">{"imports":{"/assets/a.js":"/assets/b.js"}}</script>',
    )
    await relay.stop()
    relay = await startTestRelay({ webDir: dir })
    const deep = await fetch(`${relay.httpBase}/t/general`)
    expect(deep.status).toBe(200)
    expect(deep.headers.get('content-security-policy')).toContain("script-src 'self' 'sha256-")
    expect(await deep.text()).toContain('<title>Talos</title>')
    const pdfViewer = await fetch(`${relay.httpBase}/pdf/md_${newUlid()}`)
    expect(pdfViewer.status).toBe(200)
    expect(pdfViewer.headers.get('content-type')).toContain('text/html')
    expect(await pdfViewer.text()).toContain('<title>Talos</title>')
    expect((await fetch(`${relay.httpBase}/card/c_01JBF3V7Q8K2M4N6P8R0S2T4V6`)).status).toBe(200)
    expect((await fetch(`${relay.httpBase}/api/does-not-exist`)).status).toBe(404)
    expect((await fetch(`${relay.httpBase}/assets/missing.js`)).status).toBe(404)
    const asset = await fetch(`${relay.httpBase}/assets/app.js`, { headers: { 'Accept-Encoding': 'br' } })
    expect(asset.headers.get('content-encoding')).toBe('br')
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(asset.headers.get('content-type')).toContain('text/javascript')
    expect((await fetch(`${relay.httpBase}/sw.js`)).headers.get('cache-control')).toBe('no-cache')
    const manifest = await fetch(`${relay.httpBase}/manifest.webmanifest`)
    expect(manifest.headers.get('content-type')).toContain('manifest+json')
  })

  it('leaves the Nyx sign-in return to its own route when the web app is served', async () => {
    relay = await startTestRelay({ webDir: webDir() })
    const bad = await fetch(`${relay.httpBase}/oauth/nyx?state=junk`)
    expect(bad.status).toBe(400)
    expect(await bad.text()).toContain('That sign-in did not finish')
    expect((await fetch(`${relay.httpBase}/oauth/nyx`, { method: 'HEAD' })).status).toBe(405)
  })

  it("the invite page's download leads to the newest disk image, and never to an address the feed made up", async () => {
    const real = globalThis.fetch
    const asked: string[] = []
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (!url.startsWith('https://github.com/')) return real(input, init)
      asked.push(url)
      return Response.json({ version: '1.2.3', zip_url: 'https://evil.example.net/x.zip' })
    })
    try {
      relay = await startTestRelay({ webDir: webDir() })
      const res = await fetch(`${relay.httpBase}/download/mac?c=ExampleInviteCode1234`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe(
        'https://github.com/treynortetik-creator/talos/releases/download/mac-v1.2.3/Talos-1.2.3-universal.dmg',
      )
      expect(asked).toEqual(['https://github.com/treynortetik-creator/talos/releases/latest/download/latest.json'])
      expect(macDiskImage({ version: '1.2.3/../../evil' })).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('does not serve files outside the web directory', async () => {
    const dir = webDir()
    writeFileSync(join(dir, '..', 'talos-outside.txt'), 'outside')
    relay = await startTestRelay({ webDir: dir })
    for (const p of ['/..%2ftalos-outside.txt', '/%2e%2e/talos-outside.txt', '/assets/..%2f..%2ftalos-outside.txt']) {
      const res = await fetch(`${relay.httpBase}${p}`)
      expect(await res.text(), p).not.toContain('outside')
    }
  })
})

describe('at rest', () => {
  it("the database file does not contain a sent message's plaintext, nor a reply's", async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    const mine = 'MARKER-owner-says-open-the-blue-door'
    const theirs = 'MARKER-agent-says-the-door-is-open'
    const sent = await app.sendMessage('general', mine)
    await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
    bridge.reply('general', theirs)
    await app.expectFrame('reply', (f) => f.message.text === theirs)
    const card = bridge.createCard({ thread_id: 'general', title: 'MARKER-card-title', body: 'MARKER-card-body' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    relay.runtime.store.db.pragma('wal_checkpoint(FULL)')
    const files = readdirSync(relay.dir).filter((f) => f.startsWith('relay.sqlite'))
    expect(files).toContain('relay.sqlite')
    for (const f of files) {
      const bytes = readFileSync(join(relay.dir, f))
      expect(bytes.includes('MARKER'), f).toBe(false)
      expect(bytes.includes(Buffer.from(mine)), f).toBe(false)
    }
    // sanity: the plaintext is recoverable through the relay itself
    const late = k.app({ lastSeq: 0 })
    late.lastSeq = 1
    await late.connect()
    const batch = await late.expectFrame('catchup.batch')
    expect(JSON.stringify(batch.frames)).toContain(theirs)
  })
})

describe('retention', () => {
  it('the sweeper removes rows, seen ids and files older than the buffer window, and keeps younger ones', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
    const old = await app.sendMessage('general', 'old')
    await bridge.expectFrame('message', (f) => f.id === old.id, { direction: 'in' })
    bridge.reply('general', 'old reply')
    await app.expectFrame('reply')
    const up = await fetch(`${relay.httpBase}/api/media`, {
      method: 'POST',
      body: PNG as BodyInit,
      headers: { ...SESSION, 'content-type': 'image/png' },
    })
    expect(up.status).toBe(200)
    await app.close()
    await bridge.close()
    const store = relay.runtime.store
    const count = (sql: string) => (store.db.prepare(sql).get() as { n: number }).n
    expect(count('select count(*) n from core_events')).toBeGreaterThan(0)
    expect(readdirSync(join(relay.dir, 'media'))).toHaveLength(1)

    c.jump(6 * 86_400_000) // younger than the 7-day buffer: nothing goes
    expect(count('select count(*) n from core_events')).toBeGreaterThan(0)
    expect(readdirSync(join(relay.dir, 'media'))).toHaveLength(1)

    const k2 = kit(relay)
    const b2 = await k2.bridge().connect()
    b2.reply('general', 'fresh') // written on day 6, must survive the sweep on day 8
    await b2.expectFrame('ack', (f) => f.seq !== undefined, { direction: 'in' })
    await b2.close()

    c.jump(2 * 86_400_000 + 3_600_000) // day 8: the first rows are 8 days old
    expect(count("select count(*) n from core_events where type = 'message'")).toBe(0)
    expect(count("select count(*) n from core_events where type = 'reply'")).toBe(1) // the one from day 6
    const oldSeen = `select count(*) n from core_dedup where created_at < ${c.now() - 8 * 86_400_000}`
    expect(count(`${oldSeen} and key not glob 'bf:*'`)).toBe(0)
    expect(count(`${oldSeen} and key glob 'bf:*'`)).toBe(1) // the Mac may still resend that reply (#1596)
    expect(readdirSync(join(relay.dir, 'media'))).toHaveLength(0)
    expect(count('select count(*) n from core_media where evicted = 1')).toBe(1)
    expect(store.floor()).toBeGreaterThan(1)
  })
})

describe('headless posts and bridge HTTP', () => {
  const reply = (text: string) => ({
    ...mkFrame('reply'),
    message: {
      id: `m_${newUlid()}`,
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'headless',
      created_at: new Date().toISOString(),
    },
  })

  it('accepts a signed reply once; a repeat of the same frame id is acked with the same seq and not stored twice', async () => {
    relay = await startTestRelay()
    const app = await kit(relay).connectedApp()
    const frame = reply('headless hello')
    const first = await bridgeFetch(relay, 'POST', '/bridge/post', JSON.stringify(frame), {
      'content-type': 'application/json',
    })
    expect(first.status).toBe(200)
    const a1 = (await first.json()) as { ack: { ref: string; seq: number } }
    await app.expectFrame('reply', (f) => f.message.text === 'headless hello')
    const second = await bridgeFetch(relay, 'POST', '/bridge/post', JSON.stringify(frame), {
      'content-type': 'application/json',
    })
    const a2 = (await second.json()) as { ack: { ref: string; seq: number } }
    expect(a2.ack).toEqual(a1.ack)
    await sleep(60)
    await vi.waitFor(() => expect(app.rec.of('reply', 'in')).toHaveLength(1), { timeout: 10_000 })
  })

  it('a post nobody signed, and one changed after signing, are refused and stored nowhere', async () => {
    relay = await startTestRelay()
    const { privateKey, keyId } = relay.bridgeKey
    const signed = {
      privateKey,
      keyId,
      method: 'POST',
      pathWithQuery: '/bridge/post',
      body: JSON.stringify(reply('a')),
    }
    for (const authorization of ['', await signBridgeHttp(signed)]) {
      const headers = { authorization, 'content-type': 'application/json' }
      const body = JSON.stringify(reply('forged'))
      expect((await fetch(`${relay.httpBase}/bridge/post`, { method: 'POST', headers, body })).status).toBe(401)
    }
    // signed by the Mac, but nothing this door is for
    expect(
      (
        await bridgeFetch(
          relay,
          'POST',
          '/bridge/post',
          JSON.stringify(
            mkFrame('status', { thread_id: 'general', state: 'working', since: new Date().toISOString() }),
          ),
        )
      ).status,
    ).toBe(400)
    expect(relay.runtime.store.maxSeq()).toBe(0)
  })
})

describe('push routes', () => {
  it('subscribe stores a subscription, unsubscribe removes it, bad bodies are 400', async () => {
    relay = await startTestRelay()
    const post = (body: unknown) =>
      fetch(`${relay?.httpBase}/api/push/subscribe`, {
        method: 'POST',
        headers: { ...SESSION, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post(sub())).status).toBe(204)
    expect(relay.runtime.store.listSubs()).toHaveLength(1)
    expect((await post({ endpoint: 'javascript:alert(1)', keys: { p256dh: 'a', auth: 'b' } })).status).toBe(400)
    const del = await fetch(`${relay.httpBase}/api/push/subscribe`, {
      method: 'DELETE',
      headers: { ...SESSION, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: sub().endpoint }),
    })
    expect(del.status).toBe(204)
    expect(relay.runtime.store.listSubs()).toHaveLength(0)
    const noSession = await fetch(`${relay.httpBase}/api/push/subscribe`, { method: 'POST', body: '{}' })
    expect(noSession.status).toBe(401)
  })
})
