// publish_page (docs/ORG-PAGES-SPEC.md, phase 1) through the real bridge against the fake relay's /bridge/pages.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actCertAppOnly, type CardT, cardNotice } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { PageShare } from '../src/page-share.ts'
import { type Harness, startHarness, systemNotices } from './helpers.ts'

let h: Harness
const dirs: string[] = []
/** A folder outside the Talos home, as an agent's work folder is. */
const outside = () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'pages-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await h?.stop()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const HTML = '<!doctype html><title>Rota</title><p>week 46</p>'
const pageCalls = () => h.relay.http.filter((r) => r.path.startsWith('/bridge/pages'))
const json = (res: { content: { text?: string }[] }) =>
  JSON.parse(res.content[0]?.text ?? '{}') as Record<string, unknown>

describe('publish_page', () => {
  test('publishes the HTML, signed, with its thread and title in the signed query; returns the page and its link', async () => {
    h = await startHarness()
    const res = await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', html: HTML })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const out = json(res)
    expect(out.page_id).toMatch(/^pg_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(out.version).toBe(createHash('sha256').update(HTML).digest('hex'))
    expect(out.owner_url).toBe(`https://relay.example.com/p/${out.page_id}`)
    const [call] = pageCalls()
    expect(call?.status).toBe(201)
    expect(new URL(call?.path ?? '', 'http://x').searchParams.get('thread_id')).toBe('general')
    expect(new URL(call?.path ?? '', 'http://x').searchParams.get('title')).toBe('Rota')
    expect(call?.body.toString('utf8')).toBe(HTML)
    expect(call?.headers['x-talos-sha256']).toBe(out.version as string)
    expect(String(call?.headers.authorization)).toMatch(/^TalosBridge /)
  })

  test('a queued page row stays in the outbox and only answers messages from before the update', async () => {
    h = await startHarness()
    const args = { thread_id: 'general', title: 'Rota', html: HTML }
    const first = json(await h.bridge.callTool('publish_page', args))
    const update = { ...args, page_id: first.page_id, html: `${HTML}<p>v2</p>` }
    const { transport, store, seen } = h.bridge.ctx
    const send = transport.sendDurable.bind(transport)
    const attempts: string[] = []
    transport.sendDurable = async (frame) => {
      if (frame.type !== 'reply') return send(frame)
      attempts.push(frame.id)
      store.outboxAdd(frame.id, frame.type, JSON.stringify(frame), h.bridge.ctx.clock.now())
      throw new Error('connection closed after queueing')
    }
    seen.track('general', 'm_before_update')
    const lost = json(await h.bridge.callTool('publish_page', update))
    expect(lost.thread_message).toContain('not posted')
    seen.track('general', 'm_after_update')
    const retry = json(await h.bridge.callTool('publish_page', update))
    expect(retry.unchanged).toBe(true)
    expect(retry.thread_message).toBeUndefined()
    expect(attempts).toHaveLength(1)
    expect(store.outboxGet(attempts[0]!)).toBeDefined()
    expect([...seen.unansweredIds('general')]).toEqual(['m_after_update'])
  })

  test('another thread’s page is refused with what to do instead', async () => {
    h = await startHarness()
    h.relay.pages.set('pg_01JBF3V7Q8K2M4N6P8R0S2T4V9', { thread_id: 'work', title: 'x', versions: ['a'], current: 'a' })
    const res = await h.bridge.callTool('publish_page', {
      thread_id: 'general',
      title: 'Rota',
      html: HTML,
      page_id: 'pg_01JBF3V7Q8K2M4N6P8R0S2T4V9',
    })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('was published from this thread')
    expect(h.relay.pages.get('pg_01JBF3V7Q8K2M4N6P8R0S2T4V9')?.versions).toEqual(['a'])
  })

  test('file_path obeys the same path rules as reply files: nothing protected, relative or missing is sent', async () => {
    h = await startHarness()
    const dir = outside()
    writeFileSync(join(dir, '.env'), 'KEY=placeholder')
    writeFileSync(join(h.home, 'notes.html'), HTML)
    symlinkSync(join(h.home, 'notes.html'), join(dir, 'innocent.html'))
    for (const [file_path, why] of [
      [join(dir, '.env'), 'refusing to upload a protected file'],
      [join(h.home, 'notes.html'), 'refusing to upload a protected file'],
      [join(dir, 'innocent.html'), 'refusing to upload a protected file'],
      ['rota.html', 'not an absolute path'],
      [join(dir, 'missing.html'), 'no such file'],
      [dir, 'not a regular file'],
    ]) {
      const res = await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', file_path })
      expect(res.isError, file_path).toBe(true)
      expect(res.content[0]?.text, file_path).toContain(why)
    }
    expect(pageCalls()).toEqual([])
  })
})

test('share_page makes no link before the owner’s tap, then one; the password reaches the agent and no notification', async () => {
  h = await startHarness()
  const ctx = h.bridge.ctx
  const real = ctx.http.request.bind(ctx.http)
  const page_id = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4V9'
  const version = 'a'.repeat(64)
  const made: Record<string, unknown>[] = []
  let lose = true
  ctx.http.request = async (method, path, body, ...rest) => {
    if (path !== '/bridge/page-links') return real(method, path, body, ...rest)
    const a = JSON.parse(String(body))
    if (a.action === 'list') return Response.json({ links: [], page: { title: 'Rota', version } })
    made.push(a)
    if (lose) throw new Error('the answer was lost')
    const at = '2027-01-01T00:00:00.000Z'
    const url = 'https://relay.example.com/s/abc'
    return Response.json({ page_id, media_id: null, title: 'Rota', version, shared_at: at, expires_at: null, url })
  }
  const args = { thread_id: 'general', action: 'make', page_id, password: 'maple river stone' }
  const forged = { thread_id: 'general', kind: 'publish', title: 'x', payload: { page_share: {} } }
  expect((await h.bridge.callTool('card', forged)).isError).toBe(true)
  expect((await h.bridge.callTool('share_page', args)).content[0]?.text).toContain('pending')
  const card = h.relay.frames.find((f) => f.raw.type === 'card.create')?.raw.card as CardT
  expect(card.fields[0]?.value).toBe('maple river stone')
  expect([cardNotice(card).text.includes('maple'), actCertAppOnly(card), made.length]).toEqual([false, true, 0])
  const tap = { ...mkFrame('card.resolve'), card_id: card.id, action: 'primary', payload_hash: card.payload_hash }
  h.relay.sendToBridge((await h.app.sign(tap as never)) as never, { durable: true })
  await waitFor(() => made.length === 1, 1500, 'the first try')
  lose = false
  // a new process has no memory of the try whose answer was lost: only the ledger's yes
  ctx.pageShare = new PageShare(ctx)
  await ctx.pageShare.recover()
  expect(made.map((m) => [m.once, m.version])).toEqual([card.id, card.id].map((id) => [id, version]))
  expect(h.notes.some((n) => n.content.includes('Password: maple river stone'))).toBe(true)
  expect(systemNotices(h).join()).toContain('Shared by link: https://relay.example.com/s/abc')
  expect(systemNotices(h).join()).not.toContain('maple')
  expect(ctx.ledger.get(card.id)?.state).toBe('done')
})
