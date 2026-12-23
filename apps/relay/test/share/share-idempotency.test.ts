// A retried share is one share: the app sends an `Idempotency-Key` header, the relay answers a repeat with the first
// answer and does nothing else (docs/SHARE.md "Sending twice"). REAL relay, real HTTP, FakeBridge behind.
import { request } from 'node:http'
import { RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { type FakeBridge, fakeClock, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit, PNG } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

let relay: TestRelay | null = null
const bridges: FakeBridge[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const b of bridges.splice(0)) await b.close()
  await relay?.stop()
  relay = null
})

const DEV = 'd_abcdefghijklmnopqrst'
const KEY = '0f8fad5b-d9cb-469f-a165-70867728950e'
const sess = { 'X-Test-Session': DEV, Origin: ORIGIN, 'X-Talos-CSRF': '1' }

async function world(opts: Parameters<typeof startTestRelay>[0] = {}) {
  const r = await startTestRelay(opts)
  relay = r
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(DEV, 'phone', '{}', 'b', Date.now())
  const bridge = await kit(r).bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
  bridges.push(bridge)
  return { relay: r, bridge }
}

async function mint(r: TestRelay, scopes = ['text', 'files']) {
  const res = await fetch(`${r.httpBase}/api/share/tokens`, {
    method: 'POST',
    headers: { ...sess, 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'iPhone', scopes }),
  })
  expect(res.status).toBe(200)
  return (await res.json()) as { token: { id: string }; secret: string }
}

const share = (r: TestRelay, secret: string, obj: unknown, key?: string) =>
  fetch(`${r.httpBase}/api/share`, {
    method: 'POST',
    body: JSON.stringify(obj),
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      ...(key === undefined ? {} : { 'idempotency-key': key }),
    },
  })

const photo = () => {
  const fd = new FormData()
  fd.append('file', new Blob([PNG as BlobPart], { type: 'image/png' }), 'shot.png')
  return fd
}

const items = (b: FakeBridge) => b.rec.frames.filter((f) => f.direction === 'in' && f.raw.type === 'share.item')
const count = (r: TestRelay, table: string) =>
  (r.relay.services.db.prepare(`select count(*) n from ${table}`).get() as { n: number }).n
const storedRows = (r: TestRelay) =>
  (
    r.relay.services.db.prepare("select count(*) n from core_events where type = 'message.stored'").get() as {
      n: number
    }
  ).n
const settle = () => sleep(t(300))

describe('a volume low on space (#2327)', () => {
  it('a shared file is refused with 507 and nothing is kept; text still arrives; the same key works once there is room', async () => {
    const vol = { free: 64 * 1024 * 1024, total: 1024 ** 3 }
    const { relay: r } = await world({ disk: () => vol })
    const { secret } = await mint(r)
    const send = () =>
      fetch(`${r.httpBase}/api/share`, {
        method: 'POST',
        body: photo(),
        headers: { authorization: `Bearer ${secret}`, 'idempotency-key': KEY },
      })
    const res = await send()
    expect(res.status).toBe(507)
    expect(await res.json()).toEqual(RELAY_STORAGE_LOW)
    expect(count(r, 'core_media')).toBe(0)
    expect((await share(r, secret, { text: 'just words' })).status).toBe(202)
    vol.free = 512 * 1024 * 1024
    expect((await send()).status).toBe(202)
    expect(count(r, 'core_media')).toBe(1)
  })
})

/** A multipart POST whose body is held back: the token is checked on the headers, the rest arrives on `finish()`. */
function slowShare(r: TestRelay, secret: string, text: string, key: string) {
  const boundary = '----talosonce'
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="text"\r\n\r\n${text}\r\n--${boundary}--\r\n`,
  )
  const u = new URL(`${r.httpBase}/api/share`)
  const req = request({
    host: u.hostname,
    port: u.port,
    path: u.pathname,
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'idempotency-key': key,
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length),
    },
  })
  const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on('response', (res) => {
      let b = ''
      res.on('data', (d) => {
        b += d
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }))
    })
    req.on('error', reject)
  })
  req.write(body.subarray(0, Math.floor(body.length / 2)))
  return {
    answer,
    req,
    finish: () => req.end(body.subarray(Math.floor(body.length / 2))),
  }
}

describe('a retried share is one share', () => {
  it('the same key twice: both 202 with the same share_id, one row for the owner, one share.item for the Mac', async () => {
    const w = await world()
    const { secret } = await mint(w.relay)
    const first = await share(w.relay, secret, { text: 'read this', note: 'later' }, KEY)
    expect(first.status).toBe(202)
    const { share_id } = (await first.json()) as { share_id: string }
    const again = await share(w.relay, secret, { text: 'read this', note: 'later' }, KEY)
    expect(again.status).toBe(202)
    expect(await again.json()).toEqual({ share_id })
    await settle()
    expect(items(w.bridge)).toHaveLength(1)
    const stored = w.relay.relay.services.db
      .prepare("select count(*) n from core_events where type = 'message.stored'")
      .get() as { n: number }
    expect(stored.n).toBe(1)
  })

  it('the key belongs to its token: another token with the same key is its own share', async () => {
    const w = await world()
    const one = await mint(w.relay)
    const two = await mint(w.relay)
    expect((await share(w.relay, one.secret, { text: 'x' }, KEY)).status).toBe(202)
    expect((await share(w.relay, two.secret, { text: 'x' }, KEY)).status).toBe(202)
    await settle()
    expect(items(w.bridge)).toHaveLength(2)
  })

  it('a malformed key is refused with a plain 400 and records nothing; a valid retry then goes through', async () => {
    const w = await world()
    const { secret } = await mint(w.relay)
    for (const bad of [
      'short',
      'x'.repeat(65),
      'has space in it ok ok',
      'ünïcödé-key-1234567',
      'a/b/c/d/e/f/g/h/i/j',
    ]) {
      const res = await share(w.relay, secret, { text: 'x' }, bad)
      expect(res.status, bad).toBe(400)
      expect(await res.json()).toEqual({ error: 'bad_request' })
    }
    await settle()
    expect(items(w.bridge)).toHaveLength(0)
    expect(count(w.relay, 'core_share_keys')).toBe(0)
    expect((await share(w.relay, secret, { text: 'x' }, KEY)).status).toBe(202)
  })

  it('a revoked token is refused with or without a key, even for a share it already sent', async () => {
    const w = await world()
    const { secret, token } = await mint(w.relay)
    expect((await share(w.relay, secret, { text: 'x' }, KEY)).status).toBe(202)
    const del = await fetch(`${w.relay.httpBase}/api/share/tokens/${token.id}`, { method: 'DELETE', headers: sess })
    expect(del.status).toBe(204)
    expect((await share(w.relay, secret, { text: 'x' }, KEY)).status).toBe(401)
    expect((await share(w.relay, secret, { text: 'x' })).status).toBe(401)
    expect((await share(w.relay, secret, { text: 'x' }, 'not valid')).status).toBe(401)
  })

  it('a failed step records nothing: the retry is a first attempt and the Mac gets it once', async () => {
    const w = await world()
    const { secret } = await mint(w.relay)
    vi.spyOn(w.relay.runtime.hub, 'toBridge').mockRejectedValueOnce(new Error('disk full'))
    expect((await share(w.relay, secret, { text: 'x' }, KEY)).status).toBe(500)
    expect(count(w.relay, 'core_share_keys')).toBe(0)
    // The owner's apps were already told about the first attempt (their copy commits before the Mac's), so the retry
    // adds a second Inbox row there. The Mac still gets exactly one share (docs/SHARE.md "Sending twice").
    expect(storedRows(w.relay)).toBe(1)
    const ok = await share(w.relay, secret, { text: 'x' }, KEY)
    expect(ok.status).toBe(202)
    await settle()
    expect(items(w.bridge)).toHaveLength(1)
    expect(count(w.relay, 'core_share_keys')).toBe(1)
    expect(storedRows(w.relay)).toBe(2)
  })

  it('the record is written with the Mac queue entry: it holds the share_id, and rolls back with it', async () => {
    const w = await world()
    const { secret, token } = await mint(w.relay)
    const { share_id } = (await (await share(w.relay, secret, { text: 'x' }, KEY)).json()) as { share_id: string }
    expect(w.relay.relay.services.db.prepare('select token_id, idem_key, share_id from core_share_keys').all()).toEqual(
      [{ token_id: token.id, idem_key: KEY, share_id }],
    )
    // A write that fails inside the same transaction takes the record with it.
    const real = w.relay.runtime.hub.toBridge.bind(w.relay.runtime.hub)
    let handedTheRecordToTheQueueWrite = false
    vi.spyOn(w.relay.runtime.hub, 'toBridge').mockImplementationOnce((frame, opts) => {
      handedTheRecordToTheQueueWrite = typeof opts.alsoWrite === 'function'
      return real(frame, {
        ...opts,
        alsoWrite: () => {
          opts.alsoWrite?.()
          throw new Error('late failure')
        },
      })
    })
    expect((await share(w.relay, secret, { text: 'y' }, 'second-key-0123456789')).status).toBe(500)
    expect(handedTheRecordToTheQueueWrite).toBe(true)
    expect(count(w.relay, 'core_share_keys')).toBe(1)
  })
})

describe('two copies at once', () => {
  it('the second waits for the first and answers with its share_id; one share', async () => {
    const w = await world()
    const { secret } = await mint(w.relay)
    const slow = slowShare(w.relay, secret, 'slow words', KEY)
    await sleep(t(150)) // headers are in: the first is being processed
    const second = share(w.relay, secret, { text: 'slow words' }, KEY)
    await sleep(t(150))
    slow.finish()
    const [a, b] = [await slow.answer, await second]
    expect([a.status, b.status]).toEqual([202, 202])
    expect(((await b.json()) as { share_id: string }).share_id).toBe(
      (JSON.parse(a.body) as { share_id: string }).share_id,
    )
    await settle()
    expect(items(w.bridge)).toHaveLength(1)
  })
})

describe('a stalled or dropped upload frees its key', () => {
  it('a copy that waited behind a stalled upload and timed out takes nothing; the next retry is the one share', async () => {
    const clock = fakeClock()
    const w = await world({ clock })
    const { secret } = await mint(w.relay)
    const stalled = slowShare(w.relay, secret, 'stalled words', KEY)
    await sleep(t(200))
    const waiter = share(w.relay, secret, { text: 'stalled words' }, KEY).then((res) => res.status)
    await sleep(t(200))
    clock.advance(61_000)
    expect((await stalled.answer).status).toBe(408)
    expect(await Promise.race([waiter, sleep(t(5000)).then(() => 'stuck')])).toBe(408)
    await settle()
    expect(items(w.bridge)).toHaveLength(0)
    expect((await share(w.relay, secret, { text: 'stalled words' }, KEY)).status).toBe(202)
    await settle()
    expect(items(w.bridge)).toHaveLength(1)
    stalled.req.destroy()
  })

  it('a client that hangs up mid-upload frees the key', async () => {
    const w = await world()
    const { secret } = await mint(w.relay)
    const dropped = slowShare(w.relay, secret, 'dropped words', KEY)
    dropped.answer.catch(() => undefined)
    await sleep(t(200))
    dropped.req.destroy()
    await settle()
    expect((await share(w.relay, secret, { text: 'dropped words' }, KEY)).status).toBe(202)
    await settle()
    expect(items(w.bridge)).toHaveLength(1)
  })
})
