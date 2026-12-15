// publish_page (docs/ORG-PAGES-SPEC.md, phase 1) through the real bridge against the fake relay's /bridge/pages: a signed
// raw-HTML publish naming its thread and title, a new version by page_id, another thread's page refused, the relay's caps
// said plainly, a bad title stopped before anything is sent, and no share tool anywhere.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PAGES_FULL } from '@talos-app/protocol'
import { AGENT_TOOL_NAMES, PAGE_BRIDGE_TOOLS, WORKER_THREAD_LOCKED_TOOLS } from '../src/tools/table.ts'
import { type Harness, startHarness } from './helpers.ts'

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
  test('an owner message arriving while the page is being published stays unanswered', async () => {
    h = await startHarness()
    const { http, seen } = h.bridge.ctx
    const reached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const request = http.request.bind(http)
    http.request = async (...args) => {
      reached.resolve()
      await resume.promise
      return request(...args)
    }
    const pending = h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', html: HTML })
    await reached.promise
    let id: string
    try {
      await h.app.sendMessage('general', 'When is the next meeting?')
      await h.waitNotes(1)
      id = h.notes.find((n) => n.content.includes('next meeting'))!.meta.message_id as string
      expect(seen.unansweredIds('general')).toContain(id)
    } finally {
      resume.resolve()
    }
    expect((await pending).isError).toBeFalsy()
    expect(seen.unansweredIds('general')).toContain(id)
  })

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

  test('a new page puts one agent message in the thread, carrying the page for the card', async () => {
    h = await startHarness()
    const out = json(await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', html: HTML }))
    const f = await h.relay.expectFrame('reply', (r) => r.message.page?.page_id === out.page_id, {
      direction: 'from_bridge',
    })
    expect(f.message).toMatchObject({
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: 'Published a page: “Rota”.',
      page: { page_id: out.page_id, title: 'Rota', version: out.version },
    })
  })

  test('page_id adds a version; the same bytes again are unchanged', async () => {
    h = await startHarness()
    const first = json(await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', html: HTML }))
    const second = await h.bridge.callTool('publish_page', {
      thread_id: 'general',
      title: 'Rota',
      html: `${HTML}<p>v2</p>`,
      page_id: first.page_id,
    })
    expect(json(second)).toMatchObject({ page_id: first.page_id, unchanged: false })
    const again = await h.bridge.callTool('publish_page', {
      thread_id: 'general',
      title: 'Rota',
      html: `${HTML}<p>v2</p>`,
      page_id: first.page_id,
    })
    expect(json(again).unchanged).toBe(true)
    expect(h.relay.pages.get(first.page_id as string)?.versions).toHaveLength(2)
    // one message per new page or version, none for the same bytes again
    await h.relay.expectFrame('reply', (r) => r.message.text === 'Updated the page “Rota”.', {
      direction: 'from_bridge',
    })
    const pageRows = () =>
      h.relay.frames.filter(
        (f) =>
          f.direction === 'from_bridge' && f.frame.type === 'reply' && f.frame.message.page?.page_id === first.page_id,
      )
    await new Promise((r) => setTimeout(r, 300))
    expect(pageRows()).toHaveLength(2)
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

  test('the relay full (507) is said in its own words', async () => {
    h = await startHarness()
    h.relay.refusePages({ status: 507, body: PAGES_FULL })
    const res = await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', html: HTML })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toBe(PAGES_FULL.message)
  })

  test('a title on two lines, an empty page or a bad page_id is stopped before anything is sent', async () => {
    h = await startHarness()
    for (const args of [
      { title: 'two\nlines', html: HTML },
      { title: 'Rota', html: '' },
      { title: 'Rota', html: HTML, page_id: 'not-a-page' },
    ]) {
      const res = await h.bridge.callTool('publish_page', { thread_id: 'general', ...args })
      expect(res.isError).toBe(true)
    }
    expect(pageCalls()).toEqual([])
  })

  test('file_path: the Mac reads the file and publishes its bytes, like inline html', async () => {
    h = await startHarness()
    const file = join(outside(), 'rota.html')
    writeFileSync(file, HTML)
    const res = await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', file_path: file })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    expect(json(res).version).toBe(createHash('sha256').update(HTML).digest('hex'))
    expect(pageCalls()[0]?.body.toString('utf8')).toBe(HTML)
    await h.relay.expectFrame('reply', (r) => r.message.page?.page_id === json(res).page_id, {
      direction: 'from_bridge',
    })
  })

  test('both html and file_path, or neither, is refused before anything is sent', async () => {
    h = await startHarness()
    const file = join(outside(), 'rota.html')
    writeFileSync(file, HTML)
    for (const args of [{ html: HTML, file_path: file }, {}, { html: '', file_path: file }]) {
      const res = await h.bridge.callTool('publish_page', { thread_id: 'general', title: 'Rota', ...args })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toBe('give exactly one of html or file_path')
    }
    expect(pageCalls()).toEqual([])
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

  test('file_path has the 10 MB cap and refuses an empty file, in plain words', async () => {
    h = await startHarness()
    const dir = outside()
    writeFileSync(join(dir, 'big.html'), '')
    truncateSync(join(dir, 'big.html'), 10 * 1024 * 1024 + 1)
    writeFileSync(join(dir, 'empty.html'), '')
    for (const [name, why] of [
      ['big.html', 'big.html is over 10 MB'],
      ['empty.html', 'empty.html is empty'],
    ] as const) {
      const res = await h.bridge.callTool('publish_page', {
        thread_id: 'general',
        title: 'Rota',
        file_path: join(dir, name),
      })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toBe(why)
    }
    expect(pageCalls()).toEqual([])
  })

  test('is its own group, locked to a worker’s own thread, and no tool can share a page', () => {
    expect([...PAGE_BRIDGE_TOOLS]).toEqual(['publish_page'])
    expect(WORKER_THREAD_LOCKED_TOOLS).toContain('publish_page')
    expect(AGENT_TOOL_NAMES.filter((n) => /share|unshare/.test(n))).toEqual([])
  })

  test('retry after a bridge restart posts a page update whose history insert failed', async () => {
    h = await startHarness()
    const publish = (args: Record<string, unknown>) => h.bridge.callTool('publish_page', args)
    const first = { thread_id: 'general', title: 'Rota', html: HTML }
    const { page_id } = json(await publish(first))
    const update = { ...first, page_id, html: `${HTML}<p>Week two</p>` }
    const { db } = h.bridge.ctx.store
    db.run(`CREATE TEMP TRIGGER fail_page BEFORE INSERT ON messages
      WHEN json_extract(NEW.json, '$.page.page_id') IS NOT NULL
      BEGIN SELECT RAISE(FAIL, 'temporary history failure'); END`)
    let version: unknown
    try {
      const failed = json(await publish(update))
      expect(failed.thread_message).toContain('temporary history failure')
      version = failed.version
    } finally {
      db.run('DROP TRIGGER fail_page')
    }
    await h.bridge.stop()
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
      import { Bridge } from './src/bridge.ts'
      import { loadEnv } from './src/config.ts'
      const bridge = await Bridge.create({ env: loadEnv() })
      try {
        const result = await bridge.callTool('publish_page', JSON.parse(process.env.PAGE_ARGS))
        const rows = bridge.ctx.store.page({ thread_id: 'general', limit: 50 }).messages
        console.log(JSON.stringify({ result: JSON.parse(result.content[0].text), versions: rows.map(m => m.page?.version) }))
      } finally {
        await bridge.stop()
      }
    `,
      ],
      {
        cwd: join(import.meta.dir, '..'),
        env: {
          ...process.env,
          TALOS_APP_HOME: h.home,
          TALOS_APP_RELAY_URL: h.relay.httpUrl,
          PAGE_ARGS: JSON.stringify(update),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const output = await new Response(child.stdout).text()
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
    const after = JSON.parse(output)
    expect(after.result).toMatchObject({ page_id, version, unchanged: true })
    expect(after.versions).toContain(version)
  })
})
