// Small checks on files, public addresses and what is stored readable.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROTOCOL_VERSION, RelayDescriptor } from '@talos-app/protocol'
import { fakeClock, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VERSION } from '../../src/version.ts'
import { afterEachReset } from '../auth/helpers.ts'
import { ORIGIN, type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

describe('media head', () => {
  // D4: the app probes /media/:id and /media/:id/page with HEAD before it shows a file chip or an HTML card. The probe is only
  // honest if the real relay answers HEAD the way it answers GET: 200 while it holds the bytes, 410 once the buffer let go.
  vi.setConfig({ testTimeout: t(20_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  // The relay answers every HEAD with `Connection: close` and shuts the socket. fetch's connection pool can send the next request
  // down that socket before it has seen the close, and under load that read fails with ECONNRESET (reproduced with six runs
  // of this file at once). Asking for a fresh connection each time leaves nothing to race.
  const SESSION = {
    Connection: 'close',
    'X-Test-Session': 'none',
    Origin: 'https://relay.example.com',
    'X-Talos-CSRF': '1',
  }
  const text = (s: string) => new TextEncoder().encode(s)
  const upload = (r: TestRelay, body: string, mime: string, name: string) =>
    fetch(`${r.httpBase}/api/media`, {
      method: 'POST',
      body: text(body) as BodyInit,
      headers: { ...SESSION, 'content-type': mime, 'x-talos-name': name },
    })
  const head = (r: TestRelay, path: string) => fetch(`${r.httpBase}${path}`, { method: 'HEAD', headers: SESSION })

  describe('HEAD probes of media', () => {
    it('a file: 200 with no body while the relay has it, 410 after the 7-day buffer, 404 for an unknown id', async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      const ref = (await (await upload(relay, 'a,b\n1,2\n', 'text/csv', 'rows.csv')).json()) as { media_id: string }
      const fresh = await head(relay, `/media/${ref.media_id}`)
      expect(fresh.status).toBe(200)
      expect((await fresh.arrayBuffer()).byteLength).toBe(0)
      c.jump(8 * 86_400_000)
      expect((await head(relay, `/media/${ref.media_id}`)).status).toBe(410)
      expect((await head(relay, '/media/md_00000000000000000000000000')).status).toBe(404)
    })
  })
})

describe('media idle body', () => {
  // A phone upload to /api/media waits 30 s for the relay (apps/web composerStore UPLOAD_STALL_MS), so the relay's idle cut-off
  // for the body must be longer than that: a slow link that stalls for 20 s is not an error, a silence over 45 s still is.
  vi.setConfig({ testTimeout: t(20_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const SESSION = { 'X-Test-Session': 'none', Origin: 'https://relay.example.com', 'X-Talos-CSRF': '1' }
  const real = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  /** Starts an upload whose body the test feeds by hand; `send` adds a chunk, `end` closes it. */
  function slowUpload(r: TestRelay) {
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c
      },
    })
    const res = fetch(`${r.httpBase}/api/media`, {
      method: 'POST',
      body,
      duplex: 'half',
      headers: { ...SESSION, 'content-type': 'text/plain' },
    } as RequestInit)
    return {
      res,
      send: (s: string) => ctl.enqueue(new TextEncoder().encode(s)),
      end: () => ctl.close(),
    }
  }

  describe('the upload idle cut-off is longer than the phone waits', () => {
    it('a 20 s gap between two parts of a body is not cut', async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      const up = slowUpload(relay)
      up.send('first part ')
      await real(150)
      c.advance(20_000)
      await real(50)
      up.send('second part')
      up.end()
      expect((await up.res).status).toBe(200)
    })
  })
})

describe('media sweep 90d', () => {
  // #1743: with BUFFER_DAYS=90 the sweep evicts a media row and deletes it in the same transaction; the file must still go.
  const DAY = 86_400_000
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('BUFFER_DAYS=90: an aged-out media file is removed from disk by the sweep', async () => {
    const clock = fakeClock('2026-01-01T00:00:00.000Z')
    relay = await startTestRelay({ clock, env: { BUFFER_DAYS: '90' } })
    const media = relay.runtime.media as unknown as {
      save: (a: { bytes: Uint8Array; name: string; origin: 'app' | 'bridge' }) => { ref: { media_id: string } }
    }
    const { ref } = media.save({ bytes: new TextEncoder().encode('%PDF-1.4 hello'), name: 'a.pdf', origin: 'bridge' })
    const dir = join(relay.dir, 'media')
    expect(readdirSync(dir).filter((f) => f.startsWith(ref.media_id))).toHaveLength(1)
    clock.set(clock.now() + 91 * DAY)
    relay.runtime.hub.sweep()
    const left = readdirSync(dir).filter((f) => f.startsWith(ref.media_id))
    expect(left).toEqual([])
    // the evicted row survives this sweep (so the blob name was findable) and the next sweep deletes it
    relay.runtime.hub.sweep()
    expect(
      relay.relay.services.db.prepare('select 1 from core_media where media_id = ?').get(ref.media_id),
    ).toBeUndefined()
  })
})

describe('review plaintext', () => {
  // ---- second file (review-pr5b.test.ts) ----
  it('agent-written status labels and media file names are not stored in plaintext', async () => {
    const relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge = await k.bridge().connect()
    bridge.send({
      type: 'status',
      thread_id: 'general',
      state: 'working',
      label: 'MARKERLABEL drafting the layoff memo',
      since: new Date().toISOString(),
    })
    await app.expectFrame('status', (f) => f.state === 'working')
    relay.runtime.media.save({ bytes: new Uint8Array([1, 2, 3]), name: 'MARKERNAME-offer-letter.pdf', origin: 'app' })
    await sleep(50)
    relay.runtime.store.db.pragma('wal_checkpoint(FULL)')
    const hits = readdirSync(relay.dir)
      .filter((f) => f.startsWith('relay.sqlite'))
      .flatMap((f) => {
        const b = readFileSync(join(relay.dir, f))
        return [b.includes('MARKERLABEL') ? `${f}:label` : '', b.includes('MARKERNAME') ? `${f}:name` : ''].filter(
          Boolean,
        )
      })
    await relay.stop()
    expect(hits).toEqual([])
  })
})

describe('aasa', () => {
  // WP-I6: the relay serves the Apple App Site Association for passkeys in the iPhone shell, and only when it is configured.
  const PATH = '/.well-known/apple-app-site-association'
  const IDS = { APNS_TEAM_ID: 'TEAMID1234', APNS_BUNDLE_ID: 'com.example.talos' }
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('GET /.well-known/apple-app-site-association', () => {
    it('serves webcredentials for TEAM.bundle: 200, application/json, no redirect, no auth', async () => {
      relay = await startTestRelay({ env: IDS })
      const res = await fetch(`${relay.httpBase}${PATH}`, { redirect: 'manual' })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(await res.json()).toEqual({ webcredentials: { apps: ['TEAMID1234.com.example.talos'] } })
    })
  })
})

describe('relay descriptor', () => {
  // BYOR: GET /.well-known/talos-relay is public, minted once per database, and min_app is only advisory.
  const PATH = '/.well-known/talos-relay'
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const get = async (r: TestRelay) => (await fetch(`${r.httpBase}${PATH}`)).json() as Promise<Record<string, unknown>>

  describe('GET /.well-known/talos-relay', () => {
    it('answers 200 with exactly the descriptor, no session needed', async () => {
      relay = await startTestRelay()
      const res = await fetch(`${relay.httpBase}${PATH}`)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('cache-control')).toBe('public, max-age=60')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      const body = await res.json()
      expect(Object.keys(body).sort()).toEqual(['kind', 'min_app', 'protocol', 'relay_id', 'relay_version'])
      expect(RelayDescriptor.parse(body)).toEqual(body)
      expect(body).toMatchObject({ protocol: PROTOCOL_VERSION, relay_version: VERSION, kind: 'self', min_app: '0.0.0' })
    })

    it('keeps one relay_id per database file and gives a fresh database its own', async () => {
      relay = await startTestRelay()
      const first = (await get(relay)).relay_id
      expect(first).toMatch(/^r_[a-z2-7]{20}$/)
      expect((await get(relay)).relay_id).toBe(first)
      await relay.stopKeepData()
      const again = await startTestRelay({ dir: relay.dir })
      expect((await get(again)).relay_id).toBe(first)
      await again.stopKeepData()
      const fresh = await startTestRelay()
      expect((await get(fresh)).relay_id).not.toBe(first)
      await fresh.stop()
      relay = null
      const { rmSync } = await import('node:fs')
      rmSync(again.dir, { recursive: true, force: true })
    })
  })
})

describe('text upload', () => {
  // A text file upload (the owner hit "csrf content type" on a transcript, 2026-11-04). Against the REAL auth and routes:
  // text/plain stays refused on the wire (an HTML form can send it), while the app's octet-stream + X-Talos-File-Type works.
  vi.setConfig({ testTimeout: t(30_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
    afterEachReset()
  })

  const enc = (s: string) => new TextEncoder().encode(s)

  async function up(
    rel: RealRelay,
    cookie: string,
    bytes: Uint8Array,
    type: string,
    extra: Record<string, string> = {},
    csrf = true,
  ) {
    return fetch(`${rel.httpBase}/api/media`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Cookie: cookie,
        'content-type': type,
        ...(csrf ? { 'X-Talos-CSRF': '1' } : {}),
        ...extra,
      },
      body: bytes as BodyInit,
    })
  }

  const TRANSCRIPT = enc('Alex: hello\nBo: hi there\n')

  describe('text uploads through /api/media', () => {
    it('a raw text/plain (or form) upload is still refused: the CSRF defence is kept', async () => {
      r = await startRealRelay()
      const o = await r.owner()
      for (const type of [
        'text/plain',
        'text/plain; charset=utf-8',
        'multipart/form-data; boundary=x',
        'application/x-www-form-urlencoded',
      ]) {
        const res = await up(r, o.cookie, TRANSCRIPT, type, { 'x-talos-name': 'a.txt' })
        expect(res.status, type).toBe(403)
        expect(await res.json()).toEqual({ error: 'csrf_content_type' })
      }
      // and a header cannot stand in for the Content-Type: the wire type is still the thing checked
      const sneaky = await up(r, o.cookie, TRANSCRIPT, 'text/plain', { 'x-talos-file-type': 'text/plain' })
      expect(sneaky.status).toBe(403)
    })

    it('octet-stream plus a real text type is accepted and stored with that type and name', async () => {
      r = await startRealRelay()
      const o = await r.owner()
      const cases: Array<[string, string]> = [
        ['text/plain', 'call.txt'],
        ['text/markdown', 'call.md'],
        ['text/csv', 'call.csv'],
        ['text/vtt', 'call.vtt'],
        ['application/x-subrip', 'call.srt'],
      ]
      for (const [type, name] of cases) {
        const res = await up(r, o.cookie, TRANSCRIPT, 'application/octet-stream', {
          'x-talos-file-type': type,
          'x-talos-name': encodeURIComponent(name),
        })
        expect(res.status, type).toBe(200)
        const ref = (await res.json()) as { media_id: string; mime: string; name: string; kind: string }
        expect(ref.mime).toBe(type)
        expect(ref.name).toBe(name)
        expect(ref.kind).toBe('file')
        expect(r.runtime.store.getMediaRow(ref.media_id)?.mime).toBe(type)
      }
      const json = await up(r, o.cookie, enc('{"a":1}'), 'application/octet-stream', {
        'x-talos-file-type': 'application/json',
      })
      expect(((await json.json()) as { mime: string }).mime).toBe('application/json')
    })

    it('a real type that is no text file is refused with 415', async () => {
      r = await startRealRelay()
      const o = await r.owner()
      for (const type of ['text/html', 'image/svg+xml', 'application/x-sh']) {
        const res = await up(r, o.cookie, TRANSCRIPT, 'application/octet-stream', { 'x-talos-file-type': type })
        expect([type, res.status]).toEqual([type, 415])
      }
    })
  })
})

describe('push failure', () => {
  // Review fix #25: a push that throws must never become an unhandled rejection (Node 24 exits on one).
  vi.setConfig({ testTimeout: t(20_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  describe('push failures', () => {
    it('a reply and a card still arrive when the push path throws, and nothing is left unhandled', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => unhandled.push(e)
      process.on('unhandledRejection', onUnhandled)
      try {
        r = await startRealRelay()
        const templates: string[] = []
        r.runtime.push.notify = async (intent) => {
          templates.push(intent.template)
          throw new Error('push store exploded')
        }
        const owner = await r.owner()
        const app = r.app(owner)
        await app.connect()
        const bridge = await r.bridge().connect()
        bridge.reply('general', 'hello from the Mac')
        await app.expectFrame('reply')
        bridge.createCard({ thread_id: 'general', title: 'Needs a decision' })
        await app.expectFrame('card.create')
        // A later frame arriving shows the hub kept working after both failed pushes.
        bridge.reply('general', 'still here')
        await app.expectFrame('reply', (f) => f.message.text === 'still here')
        // Both the reply and the card branch tried to push (so both failures really happened) ...
        expect(templates).toContain('needs_you')
        expect(templates.length).toBeGreaterThanOrEqual(3)
        // ... and a rejection, if any, surfaces on the next event-loop turns.
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  })
})
