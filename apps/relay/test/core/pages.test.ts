import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createDeviceKey,
  type DeviceKey,
  generateBridgeKey,
  injectFrameLinkScript,
  newUlid,
  PAGE_CSP,
  type PageInfoT,
} from '@talos-app/protocol'
import type { fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { bridgeFetch } from './helpers.ts'
import { action, owner, ownerDevice } from './page-helpers.ts'

vi.setConfig({ testTimeout: 30_000 })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})
const THREAD = 'trip'
const html = (n: number | string) => `<!doctype html><title>t</title><p>version ${n}</p>`
const withScript = (h: string) => new TextDecoder().decode(injectFrameLinkScript(new TextEncoder().encode(h)))
async function world(opts: Parameters<typeof startTestRelay>[0] = {}) {
  const r = await startTestRelay(opts)
  relay = r
  return { r, dev: await ownerDevice(r.relay.services) }
}
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex')
async function publish(
  r: TestRelay,
  body: string | Uint8Array,
  q: { thread_id?: string; title?: string; page_id?: string } = {},
) {
  const qs = new URLSearchParams({ thread_id: q.thread_id ?? THREAD, title: q.title ?? 'Rota', ...q })
  if (q.page_id === undefined) qs.delete('page_id')
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  return bridgeFetch(r, 'POST', `/bridge/pages?${qs}`, bytes, {
    'content-type': 'text/html; charset=utf-8',
    'x-talos-sha256': sha(bytes),
  })
}
const get = (r: TestRelay, path: string, h: Record<string, string> = {}) =>
  fetch(`${r.httpBase}${path}`, { headers: h, redirect: 'manual' })
async function act(
  r: TestRelay,
  dev: DeviceKey,
  pageId: string,
  type: 'page.share' | 'page.unshare' | 'page.current' | 'page.delete',
  over: Record<string, unknown> = {},
  signer: DeviceKey = dev,
) {
  const frame = await action(r.relay.services, dev, pageId, type, over, signer)
  const path = { 'page.share': 'share', 'page.unshare': 'unshare', 'page.current': 'current', 'page.delete': '' }[type]
  return fetch(`${r.httpBase}/api/pages/${pageId}${path ? `/${path}` : ''}`, {
    method: type === 'page.delete' ? 'DELETE' : 'POST',
    headers: owner(dev),
    body: JSON.stringify(frame),
  })
}
function expectPrivateHeaders(res: Response) {
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  expect(res.headers.get('cache-control')).toBe('private, no-store')
}
async function firstPage(title?: string, clock?: ReturnType<typeof fakeClock>) {
  const { r, dev } = await world(clock ? { clock } : {})
  const { page_id } = (await (await publish(r, html(1), title ? { title } : {})).json()) as { page_id: string }
  return { r, dev, page_id }
}
const pageRows = (r: TestRelay) =>
  (r.relay.services.db.prepare('select count(*) n from core_pages').get() as { n: number }).n
const versionRows = (r: TestRelay, id: string) =>
  r.relay.services.db.prepare('select hash from core_page_versions where page_id = ?').all(id)
describe('publishing (the bridge, signed)', () => {
  it('a signed publish makes a page (201): pg_ id, its version, the owner link; stored encrypted', async () => {
    const { r } = await world()
    const res = await publish(r, html(1))
    expect(res.status).toBe(201)
    const out = (await res.json()) as { page_id: string; version: string; unchanged: boolean; owner_url: string }
    expect(out.page_id).toMatch(/^pg_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(out.version).toBe(sha(html(1)))
    expect(out.unchanged).toBe(false)
    expect(out.owner_url).toBe(`${ORIGIN}/p/${out.page_id}`)
    const dir = join(r.dir, 'pages', out.page_id)
    const files = readdirSync(dir)
    expect(files).toEqual([`${out.version}.bin`])
    expect(readFileSync(join(dir, files[0] as string)).includes(Buffer.from('version 1'))).toBe(false)
  })
  it('unsigned, or signed by another key, is refused (401) and stores nothing', async () => {
    const { r } = await world()
    const path = `/bridge/pages?thread_id=${THREAD}&title=x`
    const headers = { 'content-type': 'text/html' }
    const plain = await fetch(r.httpBase + path, { method: 'POST', headers, body: html(1) })
    expect(plain.status).toBe(401)
    const fake = { httpBase: r.httpBase, bridgeKey: await generateBridgeKey() }
    const forged = await bridgeFetch(fake, 'POST', path, html(1))
    expect(forged.status).toBe(401)
    expect(pageRows(r)).toBe(0)
  })
  it('a page_id this thread did not publish, or that does not exist, is not_found (404), identical either way', async () => {
    const { r, page_id } = await firstPage()
    const other = await publish(r, html(2), { page_id, thread_id: 'work' })
    const missing = await publish(r, html(2), { page_id: `pg_${newUlid()}` })
    expect(other.status).toBe(404)
    expect(missing.status).toBe(404)
    expect(await other.text()).toBe(await missing.text())
    expect(versionRows(r, page_id)).toHaveLength(1)
  })
})
describe('the frame (the owner’s devices only in phase 1)', () => {
  it('serves the current version under exactly the page policy, private and never cached', async () => {
    const { r, dev, page_id } = await firstPage()
    await publish(r, html(2), { page_id })
    const res = await get(r, `/p/${page_id}/frame`, owner(dev))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe(PAGE_CSP)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    // word for word, so the test does not follow a loosened constant: opaque origin, script only, no network
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts; default-src 'none';/)
    const forbidden = /connect-src|allow-same-origin|allow-forms|allow-popups|allow-top-navigation/
    expect(res.headers.get('content-security-policy')).not.toMatch(forbidden)
    expectPrivateHeaders(res)
    expect(await res.text()).toBe(withScript(html(2)))
    const old = await get(r, `/p/${page_id}/frame?v=${sha(html(1))}`, owner(dev))
    expect(old.status).toBe(200)
    expect(old.headers.get('content-security-policy')).toBe(PAGE_CSP)
    expect(await old.text()).toBe(withScript(html(1)))
  })
  it('anyone without the owner’s session gets 401; the link and the frame alike', async () => {
    const { r, page_id } = await firstPage()
    expect((await get(r, `/p/${page_id}/frame`)).status).toBe(401)
    expect((await get(r, `/p/${page_id}`)).status).toBe(401)
  })
  it('the frame is never served as a top-level page (Sec-Fetch-Dest: document), only inside a frame', async () => {
    const { r, dev, page_id } = await firstPage()
    expect((await get(r, `/p/${page_id}/frame`, { ...owner(dev), 'Sec-Fetch-Dest': 'document' })).status).toBe(404)
    expect((await get(r, `/p/${page_id}/frame`, { ...owner(dev), 'Sec-Fetch-Dest': 'iframe' })).status).toBe(200)
  })
})
describe('the owner’s list and changes (device-signed)', () => {
  it('a change signed by another key (401), for another device (403), replayed (409) or for another page (400) does nothing', async () => {
    const { r, dev, page_id } = await firstPage()
    const stranger = await createDeviceKey()
    expect((await act(r, dev, page_id, 'page.unshare', {}, stranger)).status).toBe(401)
    const wrong = await action(r.relay.services, stranger, page_id, 'page.unshare')
    const post = (path: string, body: unknown) =>
      fetch(r.httpBase + path, { method: 'POST', headers: owner(dev), body: JSON.stringify(body) })
    expect((await post(`/api/pages/${page_id}/unshare`, wrong)).status).toBe(403)
    const frame = await action(r.relay.services, dev, page_id, 'page.share', { scope: 'org', emails: [] })
    const send = () => post(`/api/pages/${page_id}/share`, frame)
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(409)
    const { page_id: other } = (await (await publish(r, html(2))).json()) as { page_id: string }
    const mismatch = await action(r.relay.services, dev, page_id, 'page.unshare')
    expect((await post(`/api/pages/${other}/unshare`, mismatch)).status).toBe(400)
  })
  it('current restores a kept version; delete removes the page, its versions and its files', async () => {
    const { r, dev, page_id } = await firstPage()
    await publish(r, html(2), { page_id })
    const back = (await (await act(r, dev, page_id, 'page.current', { hash: sha(html(1)) })).json()) as PageInfoT
    expect(back.current).toBe(sha(html(1)))
    expect(await (await get(r, `/p/${page_id}/frame`, owner(dev))).text()).toBe(withScript(html(1)))
    expect((await act(r, dev, page_id, 'page.current', { hash: '0'.repeat(64) })).status).toBe(404)
    expect((await act(r, dev, page_id, 'page.delete')).status).toBe(204)
    expect(pageRows(r)).toBe(0)
    expect(versionRows(r, page_id)).toHaveLength(0)
    expect(existsSync(join(r.dir, 'pages', page_id))).toBe(false)
    expect((await get(r, `/p/${page_id}/frame`, owner(dev))).status).toBe(404)
  })
})
