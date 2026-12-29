// Small checks on files, public addresses and what is stored readable.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { afterEachReset } from '../auth/helpers.ts'
import { ORIGIN, type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { startTestRelay } from './harness.ts'
import { kit } from './helpers.ts'

describe('review plaintext', () => {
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
