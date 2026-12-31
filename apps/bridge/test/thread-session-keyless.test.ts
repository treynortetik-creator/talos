// R0754 step 1b: a thread session holds nothing that signs; its files and pages go through the live bridge on the session's own hub connection.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv, paths } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { newStoredKey } from '../src/keys.ts'
import { nullLogger } from '../src/log.ts'
import { openSeam } from '../src/safe-open.ts'
import { forgetThreads } from '../src/thread-forget.ts'
import { AnswerLostError } from '../src/transport.ts'
import { fixture, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(120_000))

const NONCE = 'test-nonce-0123456789abcdef'
const PROOF_REFUSED = "Talos couldn't confirm which thread this came from, so nothing was sent."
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

/** A live bridge with a dedicated thread `trip`, an inbox root of its own, and a connected, key-less thread session. */
async function start(o: { env?: Record<string, string> } = {}) {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'k1b-'))
  const inboxRoot = join(base, 'inbox')
  mkdirSync(join(inboxRoot, 'trip'), { recursive: true })
  mkdirSync(join(inboxRoot, 'other'), { recursive: true })
  x = await startHarness({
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
  expect(await w.startWorker()).toBe(true)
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
    expect(puts(h)).toHaveLength(0)
  })
})

describe('pages from a thread session', () => {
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

  test('a page can only be revised by its thread', async () => {
    const { w } = await start()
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

  test('incomplete, corrupt and out-of-order pages are never published', async () => {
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
    token = await begun(w)
    await piece(w, token, 0, 'ab')
    expect((await finish(w, token)).ok).toBe(false) // 2 of 3 bytes
    expect((await rpc(w, 'page_begin', { ...begin, size: 10 * 1024 * 1024 + 1 })).ok).toBe(false)
    expect(pageCalls(h)).toHaveLength(0)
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
})

describe('the session loads no key even when the key file changes (review L3)', () => {
  test('a rotated bridge.key is never read into a thread session, by the poll or by the candidates', async () => {
    const { h, w } = await start()
    expect(Reflect.get(w, 'keyRef')).toBeUndefined()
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

test('a share card asked by a thread session: the link and password go to that session, not to main', async () => {
  const { h, w } = await start()
  const ctx = h.bridge.ctx
  const real = ctx.http.request.bind(ctx.http)
  ctx.http.request = async (method, path, body, ...rest) => {
    if (path !== '/bridge/page-links') return real(method, path, body, ...rest)
    const a = JSON.parse(String(body))
    if (a.action === 'list') return Response.json({ links: [] })
    const at = '2027-01-01T00:00:00.000Z'
    const url = 'https://relay.example.com/s/abc'
    const link = { page_id: 'pg_01JBF3V7Q8K2M4N6P8R0S2T4V9', media_id: a.page_id, title: 'plan.txt' }
    return Response.json({ ...link, version: a.version, shared_at: at, expires_at: null, url })
  }
  const file_path = join(base, 'inbox', 'trip', 'plan.txt')
  writeFileSync(file_path, 'a plan')
  const args = { thread_id: 'trip', action: 'make', file_path }
  const sent = () => h.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
  const cards = () => sent().map((f) => f.raw.card as CardT)
  await w.callTool('share_page', args)
  expect(text(await w.callTool('share_page', args))).toContain('same request')
  // another password: the card that waits is replaced, not kept
  await w.callTool('share_page', { ...args, password: 'maple river stone' })
  const [old, card] = cards() as [CardT, CardT]
  expect([cards().length, ctx.ledger.get(old.id)?.state]).toEqual([2, 'superseded'])
  await h.app.resolveCard(card, 'primary', card.payload_hash)
  await waitFor(() => ctx.ledger.get(card.id)?.state === 'done', t(8000), 'the link')
  expect(text(await w.callTool('read_inbound', {}))).toContain('Password: maple river stone')
  expect(JSON.stringify(h.notes)).not.toContain('maple')
  expect(existsSync(join(ctx.paths.approved, `${card.id}.json`))).toBe(false)
  expect(ctx.store.getMessage(`m_${card.id.slice(2)}`)?.kind).toBe('card')
  const texts = () => ctx.store.kvKeys('agent_text:').filter((k) => ctx.store.kvGet(k)?.includes('maple')).length
  expect(texts()).toBe(1)
  forgetThreads(h.home, ctx.store, ['trip'])
  expect(texts()).toBe(0)
})
