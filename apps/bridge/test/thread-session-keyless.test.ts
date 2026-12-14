// R0754 step 1b: a thread session loads no key. Its files and pages go through the live bridge on the session's own hub connection:
// a real live bridge (the harness) with its hub socket and the fake relay, and a real worker-mode Bridge made `keyless` as server.ts
// makes it. The relay sees only the main bridge's signed calls; the session holds nothing that signs.
import { afterEach, describe, expect, jest, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv, paths } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { newStoredKey } from '../src/keys.ts'
import { nullLogger } from '../src/log.ts'
import { openSeam } from '../src/safe-open.ts'
import { ANSWER_LOST, AnswerLostError, MAIN_NOT_ANSWERING } from '../src/transport.ts'
import { eventually, fixture, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(120_000))

const NONCE = 'test-nonce-0123456789abcdef'
const PROOF_REFUSED = "Talos couldn't confirm which thread this came from, so nothing was sent."
const NOT_WHOLE = /^The page was not received whole \(.+\)\. Nothing was published\. Try again\.$/
const TTS = {
  TALOS_APP_TTS_CMD: JSON.stringify([fixture('fake-tts.sh'), 'file', '{out}', '{text}']),
  TALOS_APP_TTS_EXT: 'mp3',
}

let x: Harness | undefined
let base = ''
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  await x?.stop()
  x = undefined
  if (base) rmSync(base, { recursive: true, force: true })
  base = ''
})

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('')
const sha = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')
const puts = (h: Harness) => h.relay.http.filter((r) => r.method === 'PUT' && r.path.startsWith('/bridge/media/'))
const pageCalls = (h: Harness) => h.relay.http.filter((r) => r.path.startsWith('/bridge/pages'))
const rows = (h: Harness, pageId: string, version: string) =>
  h.relay.frames.filter(
    (f) =>
      f.direction === 'from_bridge' &&
      f.raw.type === 'reply' &&
      (f.raw.message as { page?: { page_id: string; version: string } }).page?.page_id === pageId &&
      (f.raw.message as { page?: { page_id: string; version: string } }).page?.version === version,
  )

/** A live bridge with a dedicated thread `trip`, an inbox root of its own, and (unless `hub` is false) a connected, key-less thread session. */
async function start(o: { env?: Record<string, string>; hub?: boolean; clock?: FakeClock } = {}) {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'k1b-'))
  const inboxRoot = join(base, 'inbox')
  mkdirSync(join(inboxRoot, 'trip'), { recursive: true })
  mkdirSync(join(inboxRoot, 'other'), { recursive: true })
  x = await startHarness({
    ...(o.clock ? { clock: o.clock } : {}),
    env: { TALOS_INBOX_ROOT: inboxRoot, ...(o.env ?? {}) },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      dedicated: { enabled: true },
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
    })) as never,
  })
  const h = x
  writeWorkers(h, pgidOf(process.pid) as number)
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_INBOX_ROOT: inboxRoot,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
    keyless: true,
  })
  workers.push(w)
  if (o.hub !== false) expect(await w.startWorker()).toBe(true)
  return { h, w, inboxRoot }
}

function writeWorkers(h: Harness, panePid: number) {
  const at = new Date(Date.now() + 30 * 60_000).toISOString()
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: at, workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: panePid,
          cwd: h.home,
          error: null,
        },
      },
    }),
  )
}

const rpc = async (w: Bridge, tool: string, args: Record<string, unknown>) =>
  (await w.hubClient?.rpc(tool, args)) as { ok: boolean; text: string }

const BEGIN = { title: 'T', size: 3, sha256: sha('abc') }
/** page_begin: its answer is the page token every later piece and the end must carry. */
const begun = async (w: Bridge, args: Record<string, unknown> = BEGIN) => {
  const a = await rpc(w, 'page_begin', args)
  expect(a.ok, a.text).toBe(true)
  return a.text
}
const piece = (w: Bridge, token: string, n: number, s: string) =>
  rpc(w, 'page_chunk', { token, n, b64: Buffer.from(s).toString('base64') })
const finish = (w: Bridge, token: string) => rpc(w, 'page_end', { token })

describe('a thread session holds no key', () => {
  test('keyRef is empty although the home has a good key, and a stray signed call has nowhere to go', async () => {
    const { w } = await start()
    expect(Reflect.get(w, 'keyRef')).toBeUndefined()
    await expect(w.ctx.http.request('GET', '/bridge/digest')).rejects.toThrow()
  })

  test('sending files, a voice reply and a page never reach the session’s own relay calls', async () => {
    const { h, w, inboxRoot } = await start({ env: TTS })
    const calls: string[] = []
    for (const m of ['request', 'putMedia', 'getMedia', 'getRaw'] as const)
      Reflect.set(w.ctx.http, m, () => {
        calls.push(m)
        throw new Error('the session signed')
      })
    writeFileSync(join(inboxRoot, 'trip', 'a.txt'), 'hello')
    const r = await w.callTool('reply', {
      thread_id: 'trip',
      text: 'with a file',
      files: [join(inboxRoot, 'trip', 'a.txt')],
      voice_text: 'spoken',
    })
    expect(r.isError, text(r)).toBeFalsy()
    const p = await w.callTool('publish_page', { thread_id: 'trip', title: 'T', html: '<p>x</p>' })
    expect(p.isError, text(p)).toBeFalsy()
    expect(calls).toEqual([])
    expect(puts(h).length).toBe(2) // the file and the audio, both signed by the main bridge
  })
})

describe('files from a thread session', () => {
  test('a file from its own inbox and one from its own folder reach the relay intact, with a kept copy', async () => {
    const { h, w, inboxRoot } = await start()
    const big = Buffer.alloc(6 * 1024 * 1024)
    for (let i = 0; i < big.length; i += 4099) big[i] = i % 251
    writeFileSync(join(inboxRoot, 'trip', 'big.bin'), big)
    const work = join(base, 'work')
    mkdirSync(work)
    writeFileSync(join(work, 'report.txt'), 'the report')
    const r = await w.callTool('reply', {
      thread_id: 'trip',
      text: 'two files',
      files: [join(inboxRoot, 'trip', 'big.bin'), join(work, 'report.txt')],
    })
    expect(r.isError, text(r)).toBeFalsy()
    const f = await h.relay.expectFrame('reply', (m) => m.message.text === 'two files', { direction: 'from_bridge' })
    const [a, b] = f.message.attachments
    expect(a?.sha256).toBe(sha(big))
    expect(a?.size).toBe(big.length)
    expect(h.relay.media.get(a?.media_id as string)?.sha256).toBe(sha(big))
    expect(new TextDecoder().decode(h.relay.media.get(b?.media_id as string)?.bytes)).toBe('the report')
    expect(Bun.file(join(paths(h.home).media, `${a?.media_id}.json`)).size).toBeGreaterThan(0) // the sidecar `media.fetch` needs
  })

  test('50 MB goes, 50 MB and a byte is refused before anything is sent', async () => {
    const { h, w, inboxRoot } = await start()
    const ok = join(inboxRoot, 'trip', 'ok.bin')
    const over = join(inboxRoot, 'trip', 'over.bin')
    writeFileSync(ok, '')
    writeFileSync(over, '')
    truncateSync(ok, 50 * 1024 * 1024)
    truncateSync(over, 50 * 1024 * 1024 + 1)
    const bad = await w.callTool('attach', { thread_id: 'trip', path: over })
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain('over 50 MB')
    expect(puts(h)).toHaveLength(0)
    const good = await w.callTool('attach', { thread_id: 'trip', path: ok })
    expect(good.isError, text(good)).toBeFalsy()
    expect(puts(h)).toHaveLength(1)
  })

  test("what the session's own checks refuse is refused by the bridge too, and nothing is uploaded", async () => {
    const { h, w, inboxRoot } = await start()
    writeFileSync(join(inboxRoot, 'other', 'x.txt'), 'other thread')
    const media = paths(h.home).media
    writeFileSync(join(media, 'md_x.png'), 'a media file')
    writeFileSync(join(base, '.env'), 'SECRET=1')
    const link = join(base, 'keylink')
    linkSync(paths(h.home).bridgeKey, link)
    // the bridge judges the line itself, whatever the session's own check said: ask it directly
    const direct = (path: string) => rpc(w, 'media_put', { path })
    for (const path of [
      join(inboxRoot, 'other', 'x.txt'),
      join(media, 'md_x.png'),
      paths(h.home).bridgeKey,
      link,
      join(base, '.env'),
      'relative/path.txt',
    ]) {
      const a = await direct(path)
      expect(a.ok, path).toBe(false)
    }
    expect((await direct(join(inboxRoot, 'other', 'x.txt'))).text).toContain('only send files from its own inbox')
    expect((await direct(join(media, 'md_x.png'))).text).toContain('cannot send a file from the Talos folder')
    expect(puts(h)).toHaveLength(0)
    // and through the tool, the same words
    const r = await w.callTool('attach', { thread_id: 'trip', path: join(inboxRoot, 'other', 'x.txt') })
    expect(text(r)).toContain('only send files from its own inbox')
  })

  test('voice_text: the bridge makes the audio, the session needs no TTS command of its own', async () => {
    const { h, w } = await start({ env: TTS })
    const r = await w.callTool('reply', { thread_id: 'trip', text: 'full text', voice_text: 'short spoken' })
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).not.toContain('voice_text')
    const f = await h.relay.expectFrame('reply', (m) => m.message.text === 'full text', { direction: 'from_bridge' })
    const voice = f.message.attachments.find((a) => a.role === 'voice_reply')
    expect(new TextDecoder().decode(h.relay.media.get(voice?.media_id as string)?.bytes)).toBe(
      'FAKE-AUDIO:short spoken',
    )
  })

  test('voice_text with no TTS command anywhere: a Mac reads it with its built-in voice; another computer says why', async () => {
    const { w } = await start()
    const r = await w.callTool('reply', { thread_id: 'trip', text: 'plain', voice_text: 'spoken' })
    if (process.platform === 'darwin') expect(text(r)).not.toContain('voice_text made no audio')
    else expect(text(r)).toContain('voice_text made no audio: no TTS command configured')
  })

  test('voice_put refuses an empty or long text', async () => {
    const { w } = await start({ env: TTS })
    expect((await rpc(w, 'voice_put', { text: '' })).ok).toBe(false)
    expect((await rpc(w, 'voice_put', { text: 'x'.repeat(1501) })).ok).toBe(false)
  })
})

describe('pages from a thread session', () => {
  test('a page: signed by the bridge, one thread row, the same words back', async () => {
    const { h, w } = await start()
    const html = '<!doctype html><title>Rota</title><p>week 46</p>'
    const r = await w.callTool('publish_page', { thread_id: 'trip', title: 'Rota', html })
    expect(r.isError, text(r)).toBeFalsy()
    const out = JSON.parse(text(r)) as { page_id: string; version: string; owner_url: string }
    expect(out.version).toBe(sha(html))
    const [call] = pageCalls(h)
    expect(String(call?.headers.authorization)).toMatch(/^TalosBridge /)
    expect(new URL(call?.path ?? '', 'http://x').searchParams.get('thread_id')).toBe('trip')
    expect(call?.body.toString('utf8')).toBe(html)
    await h.relay.expectFrame('reply', (m) => m.message.page?.page_id === out.page_id, { direction: 'from_bridge' })
    expect(rows(h, out.page_id, out.version)).toHaveLength(1)
  })

  test('a page from a file: its own inbox goes, another thread’s inbox and the Talos folder are refused', async () => {
    const { h, w, inboxRoot } = await start()
    const html = '<!-- nightly --><title>Rota</title><p>week 46</p>'
    for (const t of ['trip', 'other']) writeFileSync(join(inboxRoot, t, 'rota.html'), html)
    writeFileSync(join(h.home, 'media', 'rota.html'), html)
    const publish = (file_path: string) => w.callTool('publish_page', { thread_id: 'trip', title: 'Rota', file_path })
    const other = await publish(join(inboxRoot, 'other', 'rota.html'))
    expect(text(other)).toContain('only send files from its own inbox')
    const home = await publish(join(h.home, 'media', 'rota.html'))
    expect(text(home)).toContain('cannot send a file from the Talos folder')
    expect(pageCalls(h)).toHaveLength(0)
    const r = await publish(join(inboxRoot, 'trip', 'rota.html'))
    expect(r.isError, text(r)).toBeFalsy()
    expect(pageCalls(h)[0]?.body.toString('utf8')).toBe(html)
  })

  test('10 MiB crosses in chunks and arrives byte for byte; one byte more is refused before the relay', async () => {
    const { h, w } = await start()
    const html = `<p>${'a'.repeat(10 * 1024 * 1024 - 7)}</p>`
    expect(Buffer.byteLength(html)).toBe(10 * 1024 * 1024)
    const r = await w.callTool('publish_page', { thread_id: 'trip', title: 'Big', html })
    expect(r.isError, text(r).slice(0, 300)).toBeFalsy()
    const [call] = pageCalls(h)
    expect(call?.body.length).toBe(html.length)
    expect(sha(call?.body ?? '')).toBe(sha(html))
    const before = pageCalls(h).length
    const over = await w.callTool('publish_page', { thread_id: 'trip', title: 'Big', html: `${html}x` })
    expect(over.isError).toBe(true)
    expect(text(over)).toBe('html is over 10 MB')
    expect(pageCalls(h)).toHaveLength(before)
  })

  test('a new version by page_id; another thread’s page_id, a full relay and a bad title say what they said before', async () => {
    const { h, w } = await start()
    const first = JSON.parse(
      text(await w.callTool('publish_page', { thread_id: 'trip', title: 'A', html: '<p>1</p>' })),
    )
    const v2 = await w.callTool('publish_page', {
      thread_id: 'trip',
      title: 'A',
      html: '<p>2</p>',
      page_id: first.page_id,
    })
    expect(v2.isError, text(v2)).toBeFalsy()
    expect(
      text(
        await w.callTool('publish_page', {
          thread_id: 'trip',
          title: 'A',
          html: '<p>3</p>',
          page_id: 'pg_01JBF3V7Q8K2M4N6P8R0S2T4V6',
        }),
      ),
    ).toContain('No page pg_01JBF3V7Q8K2M4N6P8R0S2T4V6 was published from this thread')
    h.relay.refusePages({ status: 507, body: { error: 'full' } })
    const full = await w.callTool('publish_page', { thread_id: 'trip', title: 'B', html: '<p>4</p>' })
    expect(full.isError).toBe(true)
    h.relay.refusePages(null)
    const bad = await w.callTool('publish_page', { thread_id: 'trip', title: 'two\nlines', html: '<p>5</p>' })
    expect(text(bad)).toContain('title must be one line')
  })

  test('a lost answer to page_end: the retry still posts the thread row the first never got', async () => {
    const { h, w } = await start()
    const first = JSON.parse(
      text(await w.callTool('publish_page', { thread_id: 'trip', title: 'A', html: '<p>1</p>' })),
    )
    const html2 = '<p>2</p>'
    const hub = h.bridge.hub as unknown as {
      write: (c: { sock: { destroy(): void } }, m: Record<string, unknown>) => void
    }
    const orig = hub.write
    let drop = true
    hub.write = function (this: unknown, c, m) {
      if (drop && m.t === 'rpc_result' && String(m.text).includes('"status"')) {
        drop = false
        c.sock.destroy()
        return
      }
      return orig.call(this, c, m)
    }
    jest.useFakeTimers()
    try {
      const lost = await w.callTool('publish_page', {
        thread_id: 'trip',
        title: 'A',
        html: html2,
        page_id: first.page_id,
      })
      expect(lost.isError).toBe(true)
      expect(text(lost)).toBe(ANSWER_LOST)
      jest.advanceTimersByTime(3000) // the hub client reconnects three seconds after the socket closes
    } finally {
      jest.useRealTimers()
      hub.write = orig
    }
    expect(rows(h, first.page_id, sha(html2))).toHaveLength(0)
    await eventually(() => expect(w.hubClient?.connected).toBe(true), t(20_000))
    const again = await w.callTool('publish_page', {
      thread_id: 'trip',
      title: 'A',
      html: html2,
      page_id: first.page_id,
    })
    expect(again.isError, text(again)).toBeFalsy()
    expect(JSON.parse(text(again)).unchanged).toBe(true) // the relay already held it
    await eventually(() => expect(rows(h, first.page_id, sha(html2))).toHaveLength(1))
    // and a third time posts nothing more
    await w.callTool('publish_page', { thread_id: 'trip', title: 'A', html: html2, page_id: first.page_id })
    expect(rows(h, first.page_id, sha(html2))).toHaveLength(1)
  })
})

describe('the proof, on every op', () => {
  const begin = BEGIN

  test('a pid that left the pane, a changed nonce: every op is refused with the one line and the relay hears nothing', async () => {
    const { h, w, inboxRoot } = await start({ env: TTS })
    writeFileSync(join(inboxRoot, 'trip', 'a.txt'), 'hello')
    writeWorkers(h, 999_999) // the pane the supervisor recorded is no longer the one this session is in
    for (const [tool, args] of [
      ['media_put', { path: join(inboxRoot, 'trip', 'a.txt') }],
      ['voice_put', { text: 'hi' }],
      ['page_begin', begin],
    ] as const) {
      const a = await rpc(w, tool, { ...args })
      expect(a, tool).toEqual({ ok: false, text: PROOF_REFUSED })
    }
    writeWorkers(h, pgidOf(process.pid) as number)
    writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), 'another-nonce-0123456789abcdef')
    expect(await rpc(w, 'media_put', { path: join(inboxRoot, 'trip', 'a.txt') })).toEqual({
      ok: false,
      text: PROOF_REFUSED,
    })
    expect(puts(h)).toHaveLength(0)
    expect(pageCalls(h)).toHaveLength(0)
  })

  test('page_end re-proves: a session that lost its place between begin and end publishes nothing', async () => {
    const { h, w } = await start()
    const token = await begun(w)
    expect((await piece(w, token, 0, 'abc')).ok).toBe(true)
    writeWorkers(h, 999_999)
    expect(await finish(w, token)).toEqual({ ok: false, text: PROOF_REFUSED })
    expect(pageCalls(h)).toHaveLength(0)
  })

  test('a request that names another thread is refused', async () => {
    const { w } = await start()
    const a = await rpc(w, 'page_begin', { ...begin, thread_id: 'general' })
    expect(a.ok).toBe(false)
    expect(a.text).toBe('This session belongs to thread "trip" and can only send into it. Nothing was sent.')
  })

  test('a page that is not whole is never published: order, size, sha, no begin, a second begin', async () => {
    const { h, w } = await start()
    expect((await piece(w, 'pt_none', 0, 'abc')).ok).toBe(false) // no begin
    expect(await finish(w, 'pt_none')).toMatchObject({ ok: false })
    let token = await begun(w)
    expect((await piece(w, token, 1, 'abc')).ok).toBe(false) // out of order (and the page is dropped)
    token = await begun(w)
    expect((await piece(w, token, 0, 'abcd')).ok).toBe(false) // over the declared size
    token = await begun(w)
    await piece(w, token, 0, 'abx') // same size, other bytes
    const wrong = await finish(w, token)
    expect(wrong.ok).toBe(false)
    expect(wrong.text).toMatch(NOT_WHOLE)
    token = await begun(w)
    await piece(w, token, 0, 'ab')
    const short = await finish(w, token) // 2 of 3 bytes
    expect(short.text).toMatch(NOT_WHOLE)
    expect((await rpc(w, 'page_begin', { ...begin, size: 10 * 1024 * 1024 + 1 })).ok).toBe(false)
    expect((await rpc(w, 'page_begin', { ...begin, sha256: 'zz' })).ok).toBe(false)
    expect(pageCalls(h)).toHaveLength(0)
  })

  test('an old main bridge that does not know the ops: the plain restart line', async () => {
    const { h, w, inboxRoot } = await start()
    writeFileSync(join(inboxRoot, 'trip', 'a.txt'), 'hello')
    const hub = h.bridge.hub as unknown as {
      write: (c: unknown, m: Record<string, unknown>) => void
      onRpc: (c: unknown, thread: string, m: { id: string; tool: string }) => Promise<void>
    }
    const orig = hub.onRpc
    hub.onRpc = async function (this: typeof hub, c, _thread, m) {
      this.write(c, { t: 'rpc_result', id: m.id, ok: false, text: `unknown tool ${m.tool}` })
    }
    try {
      const a = await w.callTool('attach', { thread_id: 'trip', path: join(inboxRoot, 'trip', 'a.txt') })
      expect(text(a)).toMatch(
        /^Talos on this (computer|Mac) is older than this thread session, so it can't send files or pages for it yet\. Restart Talos, then try again\. Nothing was sent\.$/,
      )
      const p = await w.callTool('publish_page', { thread_id: 'trip', title: 'T', html: '<p>x</p>' })
      expect(text(p)).toMatch(/is older than this thread session/)
    } finally {
      hub.onRpc = orig
    }
  })
})

describe('the main session is not answering', () => {
  test('files, voice and pages answer the one line at once, and the relay hears nothing', async () => {
    const { h, w, inboxRoot } = await start({ env: TTS, hub: false })
    // the Talos app's own heartbeat is gone, so nothing says Main is restarting: no wait
    writeFileSync(
      join(h.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2020-01-01T00:00:00.000Z', workers_supported: true },
        threads: {},
      }),
    )
    writeFileSync(join(inboxRoot, 'trip', 'a.txt'), 'hello')
    const sent = await w.callTool('reply', {
      thread_id: 'trip',
      text: 'x',
      files: [join(inboxRoot, 'trip', 'a.txt')],
    })
    expect(sent.isError).toBe(true)
    expect(text(sent)).toBe(MAIN_NOT_ANSWERING)
    const att = await w.callTool('attach', { thread_id: 'trip', path: join(inboxRoot, 'trip', 'a.txt') })
    expect(text(att)).toBe(MAIN_NOT_ANSWERING)
    const page = await w.callTool('publish_page', { thread_id: 'trip', title: 'T', html: '<p>x</p>' })
    expect(page.isError).toBe(true)
    expect(text(page)).toBe(MAIN_NOT_ANSWERING)
    expect(MAIN_NOT_ANSWERING).toBe(
      "Talos's main session on this computer isn't answering, so nothing was sent. Try again in a minute or two.",
    )
    expect(puts(h)).toHaveLength(0)
    expect(pageCalls(h)).toHaveLength(0)
  })
})

const BUSY =
  'Another page from this thread is still being sent, so this one was not started. Nothing was published. Try again in a moment.'

describe('two pages at once (review M1)', () => {
  test('a second begin while one is open is refused, the open page is not touched, and a wrong token publishes nothing', async () => {
    const { h, w } = await start()
    const token = await begun(w)
    expect(await rpc(w, 'page_begin', BEGIN)).toEqual({ ok: false, text: BUSY })
    const wrong = await piece(w, 'pt_not-this-one', 0, 'abc')
    expect(wrong.ok).toBe(false)
    expect(wrong.text).toMatch(NOT_WHOLE)
    expect((await piece(w, token, 0, 'abc')).ok).toBe(true) // the open page still takes its piece
    const other = await finish(w, 'pt_not-this-one')
    expect(other.text).toMatch(NOT_WHOLE)
    expect(pageCalls(h)).toHaveLength(0)
    const done = await finish(w, token)
    expect(done.ok, done.text).toBe(true)
    expect(pageCalls(h)).toHaveLength(1)
    expect(sha(pageCalls(h)[0]?.body ?? '')).toBe(sha('abc'))
  })

  test('two publish_page calls in parallel: each gets its own page and its own thread row', async () => {
    const { h, w } = await start()
    const htmlA = `<p>${'A'.repeat(700 * 1024)}</p>`
    const htmlB = `<p>${'B'.repeat(900 * 1024)}</p>`
    const [a, b] = await Promise.all([
      w.callTool('publish_page', { thread_id: 'trip', title: 'Page A', html: htmlA }),
      w.callTool('publish_page', { thread_id: 'trip', title: 'Page B', html: htmlB }),
    ])
    expect(a.isError, text(a)).toBeFalsy()
    expect(b.isError, text(b)).toBeFalsy()
    const outA = JSON.parse(text(a)) as { page_id: string; version: string }
    const outB = JSON.parse(text(b)) as { page_id: string; version: string }
    expect(outA.version).toBe(sha(htmlA))
    expect(outB.version).toBe(sha(htmlB))
    expect(outA.page_id).not.toBe(outB.page_id)
    expect(
      pageCalls(h)
        .map((c) => sha(c.body))
        .sort(),
    ).toEqual([sha(htmlA), sha(htmlB)].sort())
    await eventually(() => {
      expect(rows(h, outA.page_id, outA.version)).toHaveLength(1)
      expect(rows(h, outB.page_id, outB.version)).toHaveLength(1)
    })
    const titleOf = (id: string, v: string) =>
      ((rows(h, id, v)[0]?.raw.message ?? { page: { title: '' } }) as { page: { title: string } }).page.title
    expect(titleOf(outA.page_id, outA.version)).toBe('Page A')
    expect(titleOf(outB.page_id, outB.version)).toBe('Page B')
  })
})

describe('the file that was opened is the file that was checked (review M2)', () => {
  afterEach(() => {
    openSeam.beforeOpen = undefined
  })

  test('a hard link to the key swapped in after the check is refused and nothing leaves', async () => {
    const { h, w, inboxRoot } = await start()
    const f = join(inboxRoot, 'trip', 'a.txt')
    writeFileSync(f, 'plain')
    const real = realpathSync(f)
    openSeam.beforeOpen = (p) => {
      if (p !== real) return
      unlinkSync(p)
      linkSync(paths(h.home).bridgeKey, p) // the same inode as the key, under the checked name
    }
    const r = await w.callTool('attach', { thread_id: 'trip', path: f })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('protected file')
    expect(puts(h)).toHaveLength(0)
  })

  test('another file swapped in after the check is not the file that was checked: refused for a thread session', async () => {
    const { h, w, inboxRoot } = await start()
    const f = join(inboxRoot, 'trip', 'a.txt')
    writeFileSync(f, 'plain')
    writeFileSync(join(inboxRoot, 'trip', 'b.txt'), 'another file')
    const real = realpathSync(f)
    openSeam.beforeOpen = (p) => {
      if (p !== real) return
      unlinkSync(p)
      linkSync(join(inboxRoot, 'trip', 'b.txt'), p)
      unlinkSync(join(inboxRoot, 'trip', 'b.txt')) // one name left, a different file
    }
    const r = await w.callTool('attach', { thread_id: 'trip', path: f })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('changed while it was being read')
    expect(puts(h)).toHaveLength(0)
  })

  test('a file with a second name is refused for a thread session, and still sent by the bridge for itself', async () => {
    const { h, w, inboxRoot } = await start()
    const f = join(inboxRoot, 'trip', 'a.txt')
    writeFileSync(f, 'plain')
    linkSync(f, join(inboxRoot, 'trip', 'second-name.txt'))
    const r = await w.callTool('attach', { thread_id: 'trip', path: f })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('more than one name')
    expect(puts(h)).toHaveLength(0)
    const own = await h.bridge.ctx.media.upload(f, { sender: { worker: false } }) // the owner's own command is not a thread session
    expect(own.size).toBe(5)
  })
})

describe('the session loads no key even when the key file changes (review L3)', () => {
  test('a rotated bridge.key is never read into a thread session, by the poll or by the candidates', async () => {
    const { h, w } = await start()
    const keyPath = paths(h.home).bridgeKey
    const original = readFileSync(keyPath)
    try {
      writeFileSync(keyPath, JSON.stringify(await newStoredKey()), { mode: 0o600 })
      utimesSync(keyPath, new Date(), new Date(Date.now() + 60_000))
      await (Reflect.get(w, 'checkKeyFile') as () => Promise<void>).call(w)
      expect(Reflect.get(w, 'keyRef')).toBeUndefined()
      expect(await (Reflect.get(w, 'loadKeyCandidates') as () => Promise<unknown[]>).call(w)).toEqual([])
    } finally {
      writeFileSync(keyPath, original, { mode: 0o600 })
    }
  })
})

/** Lines written at once to hub.sock on a connection that never says hello; what comes back until it closes. */
function rawHub(path: string, lines: unknown[]): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve) => {
    const out: Array<Record<string, unknown>> = []
    let buf = ''
    const s = createConnection(path)
    s.setEncoding('utf8')
    s.on('connect', () => s.write(lines.map((l) => `${JSON.stringify(l)}\n`).join('')))
    s.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        out.push(JSON.parse(buf.slice(0, nl)))
        buf = buf.slice(nl + 1)
      }
    })
    s.on('error', () => resolve(out))
    s.on('close', () => resolve(out))
  })
}

describe('who can reach the ops, and what is kept (review L5)', () => {
  test('media_put from a connection that never said hello is refused and uploads nothing', async () => {
    const { h, inboxRoot } = await start()
    writeFileSync(join(inboxRoot, 'trip', 'a.txt'), 'hello')
    const got = await rawHub(paths(h.home).hubSock, [
      { t: 'rpc', id: 'rpc_1', tool: 'media_put', args: { path: join(inboxRoot, 'trip', 'a.txt') } },
    ])
    expect(got).toEqual([{ t: 'refused', code: 'unauthorized', message: 'say hello first' }])
    expect(puts(h)).toHaveLength(0)
  })

  test('media_put on a command-line connection is not the thread session op: nothing is uploaded', async () => {
    const { h, inboxRoot } = await start()
    writeFileSync(join(inboxRoot, 'trip', 'a.txt'), 'hello')
    const got = await rawHub(paths(h.home).hubSock, [
      { t: 'cli', id: 'c_1', op: 'digest', args: {} },
      { t: 'rpc', id: 'rpc_2', tool: 'media_put', args: { path: join(inboxRoot, 'trip', 'a.txt') } },
    ])
    expect(got.some((m) => m.t === 'rpc_result')).toBe(false)
    expect(puts(h)).toHaveLength(0)
  })

  test('a page that goes quiet for 30 s is dropped', async () => {
    const clock = fakeClock(new Date().toISOString())
    const { w } = await start({ clock })
    const token = await begun(w)
    expect((await piece(w, token, 0, 'ab')).ok).toBe(true)
    clock.advance(31_000)
    const late = await finish(w, token)
    expect(late.ok).toBe(false)
    expect(late.text).toMatch(NOT_WHOLE)
    expect(late.text).toContain('no page was started')
  })

  test('a page being sent is freed when its connection closes', async () => {
    const { h, w } = await start()
    const token = await begun(w)
    await piece(w, token, 0, 'ab')
    const conns = Reflect.get(h.bridge.hub as object, 'conns') as Set<{ thread?: string; page?: unknown }>
    const mine = [...conns].find((c) => c.thread === 'trip')
    expect(mine?.page).toBeDefined()
    w.hubClient?.close()
    await eventually(() => expect(mine?.page).toBeUndefined())
  })
})

test('retrying an updated page after its thread row ack is lost leaves one row for the version', async () => {
  const { h, w } = await start()
  const args = { thread_id: 'trip', title: 'Report', html: '<p>Draft</p>' }
  const first = JSON.parse(text(await w.callTool('publish_page', args)))
  const update = { ...args, page_id: first.page_id, html: '<p>Revised</p>' }
  const hub = h.bridge.hub as unknown as {
    write(c: { sock: { destroy(): void } }, m: Record<string, unknown>): void
  }
  const write = hub.write
  hub.write = function (c, m) {
    if (m.t === 'ack' && m.state === 'sent') return c.sock.destroy()
    return write.call(this, c, m)
  }
  try {
    const lost = JSON.parse(text(await w.callTool('publish_page', update)))
    expect(lost.thread_message).toContain('not posted')
  } finally {
    hub.write = write
  }
  expect(rows(h, first.page_id, sha(update.html))).toHaveLength(1)
  expect(await w.hubClient?.ensureConnected()).toBe(true)
  const retry = JSON.parse(text(await w.callTool('publish_page', update)))
  expect(retry.unchanged).toBe(true)
  expect(rows(h, first.page_id, sha(update.html))).toHaveLength(1)
})

test('a page row lost before the hub took it retries the original frame', async () => {
  const { h, w } = await start()
  const args = { thread_id: 'trip', title: 'Report', html: '<p>Draft</p>' }
  const first = JSON.parse(text(await w.callTool('publish_page', args)))
  const update = { ...args, page_id: first.page_id, html: '<p>Revised</p>' }
  const { transport } = w.ctx
  const send = transport.sendDurable.bind(transport)
  const attempts: unknown[] = []
  transport.sendDurable = async (frame) => {
    if (frame.type === 'reply') {
      attempts.push(frame)
      if (attempts.length === 1) throw new AnswerLostError()
    }
    return send(frame)
  }
  const lost = JSON.parse(text(await w.callTool('publish_page', update)))
  expect(lost.thread_message).toContain('not posted')
  expect(rows(h, first.page_id, sha(update.html))).toHaveLength(0)
  const retry = JSON.parse(text(await w.callTool('publish_page', update)))
  expect(retry.unchanged).toBe(true)
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toEqual(attempts[0])
  expect(rows(h, first.page_id, sha(update.html))).toHaveLength(1)
})

describe('display titles', () => {
  test('attach accepts the same long display title in Main and a thread session', async () => {
    const { h, w, inboxRoot } = await start()
    const path = join(inboxRoot, 'trip', 'report.txt')
    writeFileSync(path, 'report')
    const args = { path, title: 'a'.repeat(201) }
    const main = await h.bridge.callTool('attach', { ...args, thread_id: 'general' })
    expect(main.isError, text(main)).toBeFalsy()
    const worker = await w.callTool('attach', { ...args, thread_id: 'trip' })
    expect(worker.isError, text(worker)).toBeFalsy()
  })
})
