import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fromSpecCsp,
  generateBridgeKey,
  newUlid,
  PAGE_CSP,
  PageLink,
  sha256Hex,
  signBridgeHttp,
} from '@talos-app/protocol'
import { expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { pageRow, publishPage } from '../../src/core/pages-store.ts'
import { createRelayServices, runtimeOf } from '../../src/core/runtime.ts'
import { buildApp } from '../../src/routes.ts'
import { createFakeServices, testEnv } from '../helpers/fake-services.ts'
import { installTestAuth } from '../helpers/test-auth.ts'
import { action, owner, ownerDevice } from './page-helpers.ts'

it('flag:PUBLIC_PAGE_LINKS a frozen page is shared until it ends', async ({ onTestFinished }) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'page-link-'))
  const { db } = createFakeServices()
  const env = testEnv({ DATA_DIR: dataDir })
  const s = createRelayServices({ env, db, disk: () => null })
  const rt = runtimeOf(s)
  onTestFinished(() => {
    resetAuthImplementation()
    rt.stop()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const key = await generateBridgeKey()
  installTestAuth({ bridgeKey: key })
  const app = buildApp(s)
  const dev = await ownerDevice(s)
  const headers = owner(dev)
  const bytes = Buffer.from('<!doctype html><title>First & <test></title><p>First</p>')
  const thread_id = 'private_thread'
  const deps = { ...s, dataDir }
  const caps = { maxBytes: 10000, maxPages: 10 }
  const p = publishPage(deps, { thread_id, title: 'Private title' }, bytes, caps)
  if (p.kind !== 'ok') throw Error(p.kind)
  const { page_id: id, version } = p
  const path = `/api/pages/${id}/share`
  const fields = { scope: 'link', thread_id, version }
  const body = JSON.stringify(fields)
  const method = 'POST'
  const authorization = await signBridgeHttp({ ...key, method, pathWithQuery: path, body })
  expect((await app.request(path, { method, headers, body })).status).toBe(400)
  expect((await app.request(path, { method, headers: { authorization }, body })).status).toBe(401)
  const post = async (page: string, verb = 'share', data = fields) =>
    app.request(`/api/pages/${page}/${verb}`, {
      method,
      headers,
      body: JSON.stringify(await action(s, dev, page, `page.${verb}`, verb === 'share' ? data : { scope: 'link' })),
    })
  const media = { bytes, claimedMime: 'text/html', name: 'test.html', origin: 'bridge' as const }
  expect((await post(rt.media.save({ ...media, appCsp: fromSpecCsp({}).csp }).ref.media_id)).status).toBe(404)
  const link = PageLink.parse(await (await post(id)).json())
  expect(Date.parse(link.expires_at ?? '') - Date.parse(link.shared_at)).toBe(30 * 86_400_000)
  expect(await (await app.request('/api/page-links', { headers })).json()).toEqual([link])
  for (let i = 0; i < 11; i++)
    publishPage(deps, { page_id: id, thread_id, title: 'Later' }, Buffer.from(`Later${i}`), caps)
  const res = await app.request(link.url)
  expect(res.status).toBe(200)
  expect(res.headers.has('set-cookie')).toBe(false)
  expect(res.headers.get('content-security-policy')).toBe(PAGE_CSP)
  expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  expect(res.headers.get('cache-control')).toBe('no-store')
  const html = await res.text()
  expect(html).toContain('<title>First &amp; &lt;test&gt;</title><iframe')
  expect(html).toContain('scrollIntoView()')
  expect(html).not.toMatch(/Later|Private title|private_thread|pg_|dev_/)
  const outgoing = Object.assign(new EventEmitter(), { setTimeout: vi.fn() })
  const open = (ip: string) => app.request(link.url, { headers: { 'x-real-ip': ip } }, { outgoing })
  for (let i = 0; i < 9; i++) expect((await open('192.0.2.1')).status).toBe(200) // small: no place taken
  db.prepare('update core_page_versions set bytes = ?').run(512 * 1024)
  for (let i = 0; i < 4; i++) expect((await open('192.0.2.1')).status).toBe(200)
  const busy = await open('192.0.2.1')
  expect([busy.status, busy.headers.get('retry-after')]).toEqual([503, '5'])
  for (let i = 0; i < 4; i++) expect((await open('192.0.2.2')).status).toBe(200)
  expect((await open('192.0.2.3')).status).toBe(503)
  expect(outgoing.setTimeout).toHaveBeenCalledWith(60_000)
  outgoing.emit('close')
  expect((await open('192.0.2.1')).status).toBe(200)
  outgoing.emit('finish')
  const edit = (password?: string) => ({ ...fields, edit_link: sha256Hex(link.url), ...(password && { password }) })
  expect(await (await post(id, 'share', edit('test words'))).json()).toEqual({ ...link, protected: true })
  expect(await (await app.request(link.url)).text()).not.toContain('<iframe')
  const unlock = (password: string, ip = '192.0.2.1') =>
    app.request(link.url, { method, headers: { 'x-real-ip': ip }, body: new URLSearchParams({ password }) })
  const cookie = (await unlock('test words')).headers.get('set-cookie') ?? ''
  expect(cookie).toContain(`Path=${new URL(link.url).pathname}`)
  const visit = async () => (await app.request(link.url, { headers: { cookie: cookie.split(';')[0] } })).text()
  expect(await visit()).toBe(html)
  expect((await post(id, 'share', edit('other words'))).status).toBe(200)
  expect(await visit()).toContain('Enter the password')
  for (let i = 0; i < 9; i++) expect((await unlock('wrong')).status).toBe(401)
  expect(await (await unlock('wrong')).text()).toContain('Too many tries. Try again in 15 minutes.')
  expect((await unlock('other words')).status).toBe(429)
  expect((await unlock('other words', '192.0.2.2')).status).toBe(303)
  expect(await (await post(id, 'share', edit())).json()).toEqual(link)
  const { status, headers: h } = await unlock('other words')
  expect([status, h.get('location'), h.get('set-cookie')]).toEqual([303, new URL(link.url).pathname, null])
  expect(await (await app.request(link.url)).text()).toBe(html)
  const missing = async (url: string) => {
    const r = await app.request(url)
    return [r.status, await r.text()]
  }
  const unknown = await missing(`/s/${'a'.repeat(43)}`)
  expect(unknown).toEqual([404, expect.stringContaining('name="viewport"')])
  expect(unknown[1]).toMatch(/page (isn['’]t shared anymore|is no longer shared)/i)
  const ends = db.prepare('update core_page_links set expires_at = ? where page_id = ?')
  ends.run(Date.now() - 1, id) // past its end, before any sweep
  expect(await missing(link.url)).toEqual(unknown)
  ends.run(Date.now() + 60_000, id)
  expect((await app.request(link.url)).status).toBe(200)
  expect((await post(id, 'unshare')).status).toBe(200)
  expect(await missing(link.url)).toEqual(unknown)
  // the Mac's own way in (share_page): one thread's pages, the version its card showed, one link per card
  const ask = async (data: Record<string, unknown>) => {
    const pathWithQuery = '/bridge/page-links'
    const body = JSON.stringify({ thread_id, ...data })
    const authorization = await signBridgeHttp({ ...key, method, pathWithQuery, body })
    const r = await app.request(pathWithQuery, { method, headers: { authorization }, body })
    return [r.status, await r.json()]
  }
  const once = `c_${newUlid()}`
  const make = { action: 'make', page_id: id, version: pageRow(db, id)?.current_hash, ends_days: 7, once }
  expect(await ask({ ...make, thread_id: 'other' })).toEqual([410, { error: 'not_found' }])
  expect(await ask({ ...make, version })).toEqual([409, { error: 'changed' }])
  const [first, again] = await Promise.all([ask(make), ask(make)])
  expect(first).toEqual([200, expect.objectContaining({ page_id: id })])
  expect(again).toEqual(first)
  expect(await ask({ action: 'list', thread_id: 'other' })).toEqual([200, { links: [] }])
  expect(await ask({ action: 'stop', page_id: id, thread_id: 'other' })).toEqual([410, { error: 'not_found' }])
  expect(await ask({ action: 'stop', page_id: id })).toEqual([200, { stopped: true }])
  expect(await ask(make)).toEqual([410, { error: 'ended' }])
  // a file that is no page never comes as something that runs
  const doc = { bytes: Buffer.from('PK\x03\x04 1'), claimedMime: 'application/zip', name: 'a<b>.zip' }
  const { media_id, sha256 } = rt.media.save({ ...doc, origin: 'bridge' }).ref
  const [, sent] = await ask({ ...make, page_id: media_id, version: sha256, once: `c_${newUlid()}` })
  expect(await (await app.request(sent.url)).text()).toContain('<h1>a&lt;b&gt;.zip</h1><p>6 B</p>')
  const raw = (await app.request(`${sent.url}?download`)).headers
  expect([raw.get('content-type'), raw.get('x-content-type-options')]).toEqual(['application/octet-stream', 'nosniff'])
  expect(raw.get('content-disposition')).toMatch(/^attachment/)
  const file = rt.media.save(media).ref
  const copy = PageLink.parse(await (await post(file.media_id)).json())
  expect((await post(copy.page_id, 'unshare')).status).toBe(200)
  expect(pageRow(db, copy.page_id)).toBeUndefined()
  const next = PageLink.parse(await (await post(file.media_id)).json())
  expect(next.url).not.toBe(copy.url)
  expect(await missing(copy.url)).toEqual(unknown)
  db.prepare('delete from core_media where media_id = ?').run(file.media_id)
  expect((await app.request(next.url)).status).toBe(200)
  env.PUBLIC_PAGE_LINKS = testEnv({ PUBLIC_PAGE_LINKS: '0' }).PUBLIC_PAGE_LINKS
  expect(await missing(next.url)).toEqual(unknown)
  expect((await post(next.page_id)).status).toBe(404)
  expect(await ask({ action: 'list' })).toEqual([403, { error: 'off' }])
  env.PUBLIC_PAGE_LINKS = testEnv().PUBLIC_PAGE_LINKS
  rt.store.setConfig({ ...DEFAULT_AGENT_CONFIG, deleted_threads: [thread_id] })
  expect(await missing(next.url)).toEqual(unknown)
  expect(pageRow(db, next.page_id)).toBeUndefined()
  expect(pageRow(db, id)).toBeDefined()
})
