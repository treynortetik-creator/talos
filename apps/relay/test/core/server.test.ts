// Static web serving, security headers, health, encryption at rest, retention, headless posts, push routes.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { appCsp, newUlid, signBridgeHttp } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { macDiskImage } from '../../src/core/mac-download.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch, kit } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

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
  it('serves security headers, the exact CSP and compressed assets, with app fallback only for page routes', async () => {
    relay = await startTestRelay({ webDir: webDir() })
    const res = await fetch(`${relay.httpBase}/`, { headers: { 'Accept-Encoding': 'gzip' } })
    const plain = await fetch(`${relay.httpBase}/index.html`, { headers: { 'Accept-Encoding': 'gzip;q=0' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const h = (k: string) => res.headers.get(k)
    expect(h('content-encoding')).toBe('gzip')
    expect(h('vary')).toContain('Accept-Encoding')
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(await res.text()).toBe(await plain.text())
    expect(h('content-security-policy')).toBe(appCsp('https://relay.example.com')) // word for word: csp.test.ts
    expect(h('strict-transport-security')).toBe('max-age=63072000')
    expect(h('x-content-type-options')).toBe('nosniff')
    expect(h('referrer-policy')).toBe('no-referrer')
    expect(h('permissions-policy')).toBe('microphone=(), camera=(), geolocation=(), payment=()')
    const call = await fetch(`${relay.httpBase}/hands-free?chat=general`)
    expect(call.headers.get('permissions-policy')).toContain('microphone=(self)')
    expect(call.headers.get('content-security-policy')).toContain('https://api.openai.com')
    expect(h('cross-origin-opener-policy')).toBe('same-origin')
    expect(h('cross-origin-resource-policy')).toBe('same-origin')
    expect(h('etag')).toBe(`W/${plain.headers.get('etag')}`)
    const dir = webDir()
    writeFileSync(
      join(dir, 'index.html'),
      '<title>Talos</title><script type="importmap">{"imports":{"/assets/a.js":"/assets/b.js"}}</script>',
    )
    await relay.stop()
    relay = await startTestRelay({ webDir: dir })
    for (const path of ['/', '/t/general', `/pdf/md_${newUlid()}`, '/card/c_01JBF3V7Q8K2M4N6P8R0S2T4V6']) {
      const res = await fetch(`${relay.httpBase}${path}`, { headers: { 'Accept-Encoding': 'gzip' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-encoding')).toBe('gzip')
      expect(res.headers.get('content-type')).toContain('text/html')
      // the policy names the import map's hash: without it the page would not start
      expect(res.headers.get('content-security-policy')).toContain("script-src 'self' 'sha256-")
      expect(await res.text()).toContain('<title>Talos</title>')
    }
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
        'https://github.com/treynortetik-creator/talos/releases/download/mac-v1.2.3/Talos-Intel.dmg',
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
