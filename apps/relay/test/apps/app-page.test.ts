// MCP Apps AP2, the page route: PUT /bridge/media/:id with X-Talos-App-Csp and GET /media/:id/app (spec M3.5, M6.3).
// Everything goes through the real relay over HTTP; the app content is hostile, so the assertions are on the exact bytes
// of the headers and on what is (not) stored after a refusal.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildAppCsp, jcs, LOCKED_PAGE_CSP, PAGE_CSP } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { b64url, getApp, goodCsp, goodHeader, newMediaId, PAGE, putPage, SESSION, text } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})
const start = async () => (relay = await startTestRelay())
// any blob (legacy <id>.bin or <id>.<sha256>.bin, staged or not) stored for this id
const mediaFiles = (r: TestRelay, id: string) =>
  existsSync(join(r.dir, 'media')) && readdirSync(join(r.dir, 'media')).some((f) => f.startsWith(`${id}.`))

describe('GET /media/:id/app serves exactly the M3.5 headers', () => {
  it('real entry point: a stored app_csp gives the sandbox CSP, the policy builder output and the fixed headers', async () => {
    const r = await start()
    const id = newMediaId()
    expect((await putPage(r, id, { csp: goodHeader() })).status).toBe(200)
    const res = await getApp(r, id)
    expect(res.status).toBe(200)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PAGE) // no link script in an app page
    const h = res.headers
    expect(h.get('content-type')).toBe('text/html; charset=utf-8')
    expect(h.get('content-security-policy')).toBe(`sandbox allow-scripts; ${buildAppCsp(goodCsp())}`)
    expect(h.get('permissions-policy')).toBe(
      'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), fullscreen=()',
    )
    expect(h.get('referrer-policy')).toBe('no-referrer')
    expect(h.get('x-content-type-options')).toBe('nosniff')
    expect(h.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(h.get('cache-control')).toBe('private, no-store')
  })

  it('the policy has no unsafe-inline for scripts, no self, and an opaque origin (no allow-same-origin)', async () => {
    const r = await start()
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    const csp = (await getApp(r, id)).headers.get('content-security-policy') ?? ''
    expect(csp.startsWith('sandbox allow-scripts;')).toBe(true)
    expect(csp).not.toMatch(/allow-same-origin/)
    const script = csp.split('; ').find((d) => d.startsWith('script-src ')) ?? ''
    expect(script).not.toMatch(/unsafe-inline|unsafe-eval|'self'|\*/)
    expect(script).toContain(`'sha256-${'A'.repeat(43)}='`)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain('connect-src https://api.example.com')
  })

  it('needs a session: no cookie is 401, the page is not served', async () => {
    const r = await start()
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    const res = await getApp(r, id, { Origin: 'https://relay.example.com' })
    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('<script>')
  })

  it('evicted: 410 with rehydrate, and the policy survives so a re-upload with the header serves again', async () => {
    const r = await start()
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    await r.runtime.media.remove(id)
    const gone = await getApp(r, id)
    expect(gone.status).toBe(410)
    expect(await gone.json()).toEqual({ error: 'gone', rehydrate: true })
    expect((await putPage(r, id, { csp: goodHeader() })).status).toBe(200)
    expect((await getApp(r, id)).status).toBe(200)
  })

  it('a re-upload WITHOUT the header clears the policy: the page is no longer an app page', async () => {
    const r = await start()
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    expect((await getApp(r, id)).status).toBe(200)
    await putPage(r, id)
    expect((await getApp(r, id)).status).toBe(404)
  })
})

describe('PUT /bridge/media/:id with X-Talos-App-Csp refuses, and stores nothing when it does', () => {
  const refused = async (r: TestRelay, header: string | null, opts: { body?: Uint8Array; mime?: string } = {}) => {
    const id = newMediaId()
    const res = await putPage(r, id, { csp: header, ...opts })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('bad_app_csp')
    expect(r.runtime.store.getMediaRow(id)).toBeUndefined()
    expect(mediaFiles(r, id)).toBe(false)
    expect((await getApp(r, id)).status).toBe(404)
  }
  const enc = (c: unknown) => b64url(jcs(c))

  it('bad base64url, not JSON, JSON that is not a policy', async () => {
    const r = await start()
    await refused(r, '!!!not base64!!!')
    await refused(r, b64url('not json'))
    await refused(r, enc('a string'))
    await refused(r, enc([]))
    await refused(r, enc({}))
  })

  it.each([
    ["'unsafe-eval'", { connect_domains: ["'unsafe-eval'"] }],
    ['a semicolon', { connect_domains: ['https://a.example.com;script-src *'] }],
    ['a short script hash', { script_hashes: ['sha256-AAAA='] }],
  ])('rejects %s', async (_name, patch) => {
    const r = await start()
    await refused(r, enc({ ...goodCsp(), ...patch }))
  })

  it.each([
    ['the relay host', ['https://relay.example.com']],
    ['a wildcard covering the relay host', ['https://*.example.com']],
    ['the relay host with its port spelled out', ['https://relay.example.com:443']],
  ])('rejects %s in connect_domains (the app could reach the owner session)', async (_n, list) => {
    const r = await start()
    await refused(r, enc({ ...goodCsp(), connect_domains: list }))
  })

  it('rejects the relay host in a script URL and in a frame list too', async () => {
    const r = await start()
    await refused(r, enc({ ...goodCsp(), script_urls: ['https://relay.example.com/assets/x.js'] }))
    await refused(r, enc({ ...goodCsp(), frame_domains: ['https://relay.example.com'] }))
  })

  it('an unsigned or wrongly signed PUT with a policy stores nothing', async () => {
    const r = await start()
    const id = newMediaId()
    const res = await fetch(`${r.httpBase}/bridge/media/${id}`, {
      method: 'PUT',
      body: PAGE as BodyInit,
      headers: { 'content-type': 'text/html', 'x-talos-app-csp': goodHeader() },
    })
    expect(res.status).toBe(401)
    expect(r.runtime.store.getMediaRow(id)).toBeUndefined()
  })
})

describe('an app page is only ever served under its approved policy', () => {
  it('/media/:id/page (inline scripts allowed) 404s for an app page; an ordinary HTML page still works there', async () => {
    const r = await start()
    const app = newMediaId()
    const plain = newMediaId()
    await putPage(r, app, { csp: goodHeader() })
    await putPage(r, plain)
    const viaPage = await fetch(`${r.httpBase}/media/${app}/page`, { headers: SESSION })
    expect(viaPage.status).toBe(404)
    expect(await viaPage.text()).not.toContain('<script>')
    expect((await fetch(`${r.httpBase}/media/${plain}/page`, { headers: SESSION })).status).toBe(200)
  })

  it('a stored policy that no longer opens or parses fails closed: 404, never the page', async () => {
    const r = await start()
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    expect((await getApp(r, id)).status).toBe(200)
    r.runtime.store.db.prepare('update core_media set app_csp = ? where media_id = ?').run(Buffer.from('garbage'), id)
    expect((await getApp(r, id)).status).toBe(404)
  })

  it('R1-4: an app page whose stored policy will not parse never falls back to PAGE_CSP: /page gives the no-script policy and logs', async () => {
    const warns: string[] = []
    const log: Logger = {
      debug() {},
      info() {},
      warn: (_o, msg) => void warns.push(msg ?? ''),
      error() {},
      child: () => log,
    }
    relay = await startTestRelay({ log })
    const r = relay
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    // A readable policy: /page refuses the app page outright.
    expect((await fetch(`${r.httpBase}/media/${id}/page`, { headers: SESSION })).status).toBe(404)
    r.runtime.store.db.prepare('update core_media set app_csp = ? where media_id = ?').run(Buffer.from('garbage'), id)
    const res = await fetch(`${r.httpBase}/media/${id}/page`, { headers: SESSION })
    const csp = res.headers.get('content-security-policy')
    expect(csp).not.toBe(PAGE_CSP)
    expect(csp).toBe(LOCKED_PAGE_CSP)
    expect(csp).not.toContain('script-src')
    expect(csp).not.toContain('allow-scripts')
    expect(warns).toContain('app page policy unreadable: served with no script')
    // no script is run there, and none is added: the locked page is the stored bytes
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PAGE)
    expect((await getApp(r, id)).status).toBe(404)
  })

  it('the policy is encrypted at rest (no domain appears in the database file)', async () => {
    const r = await start()
    const id = newMediaId()
    await putPage(r, id, { csp: goodHeader() })
    const blob = r.runtime.store.db.prepare('select app_csp from core_media where media_id = ?').get(id) as {
      app_csp: Buffer
    }
    expect(Buffer.isBuffer(blob.app_csp)).toBe(true)
    expect(blob.app_csp.toString('latin1')).not.toContain('example.com')
  })
})
