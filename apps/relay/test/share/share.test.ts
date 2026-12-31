import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RELAY_STORAGE_LOW, SHARE_SECRET_RE, signBridgeHttp } from '@talos-app/protocol'
import { type FakeBridge, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/routes.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit, PNG } from '../core/helpers.ts'

vi.setConfig({ testTimeout: 30_000 })

let relay: TestRelay | null = null
const bridges: FakeBridge[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const b of bridges.splice(0)) await b.close()
  await relay?.stop()
  relay = null
})

const DEV = 'd_abcdefghijklmnopqrst'
const sess = (device = DEV) => ({ 'X-Test-Session': device, Origin: ORIGIN, 'X-Talos-CSRF': '1' })

function addDevice(r: TestRelay, id = DEV, o: { pinned?: number; revoked?: number } = {}) {
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(id, 'phone', '{}', 'b', o.pinned ?? 1, o.revoked ?? 0, Date.now())
}

async function create(
  r: TestRelay,
  body: Record<string, unknown> = { label: 'iPhone', scopes: ['text'] },
  device = DEV,
) {
  const res = await fetch(`${r.httpBase}/api/share/tokens`, {
    method: 'POST',
    headers: { ...sess(device), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res
}
async function mint(r: TestRelay, scopes: string[] = ['text'], label = 'iPhone') {
  const res = await create(r, { label, scopes })
  expect(res.status).toBe(200)
  return (await res.json()) as { token: { id: string }; secret: string }
}
const post = (r: TestRelay, secret: string, body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`${r.httpBase}/api/share`, {
    method: 'POST',
    body,
    headers: { authorization: `Bearer ${secret}`, ...headers },
  })
const postJson = (r: TestRelay, secret: string, obj: unknown, key?: string) =>
  post(r, secret, JSON.stringify(obj), {
    'content-type': 'application/json',
    ...(key ? { 'idempotency-key': key } : {}),
  })
async function offline(opts: Parameters<typeof startTestRelay>[0] = {}) {
  relay = await startTestRelay(opts)
  addDevice(relay)
  return { relay }
}
async function world() {
  const { relay } = await offline()
  const b = await kit(relay).bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
  bridges.push(b)
  return { relay, bridge: b }
}

describe('share tokens', () => {
  it('create without a pinned device is 403; the secret has the documented shape and is never stored', async () => {
    relay = await startTestRelay()
    addDevice(relay)
    expect((await create(relay, undefined, 'none')).status).toBe(403)
    const { secret, token } = await mint(relay, ['text', 'files'])
    expect(secret).toMatch(SHARE_SECRET_RE)
    expect(token).toMatchObject({ label: 'iPhone', device_id: DEV, scopes: ['text', 'files'], last_used_at: null })
    // not in any column, not in any file under DATA_DIR (db, wal, media)
    const rows = JSON.stringify(relay.relay.services.db.prepare('select * from core_share_tokens').all())
    expect(rows).not.toContain(secret)
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
      )
    for (const f of walk(relay.dir)) expect(readFileSync(f).includes(secret)).toBe(false)
  })
  it('invalid tokens are rejected before the body is read and text tokens have a size cap', async () => {
    const w = await offline()
    const { secret } = await mint(w.relay)
    expect((await postJson(w.relay, `talos_share_${'b'.repeat(43)}`, { text: 'x' })).status).toBe(401)
    let read = false
    const body = new ReadableStream(
      {
        pull(c) {
          read = true
          c.close()
        },
      },
      { highWaterMark: 0 },
    )
    const rejected = await buildApp(w.relay.relay.services).request(
      new Request(`${w.relay.httpBase}/api/share`, { method: 'POST', body, duplex: 'half' } as RequestInit),
    )
    expect(rejected.status).toBe(401)
    expect(read).toBe(false)
    expect((await postJson(w.relay, secret, { text: 'x'.repeat(140000) })).status).toBe(413)
    expect((await postJson(w.relay, secret, { text: 'x' })).status).toBe(202)
  })
  it('lands one Inbox row: author owner, via share, thread inbox, content apart from the note; the bridge gets share.item', async () => {
    const w = await world()
    const { secret, token } = await mint(w.relay)
    const longLink = `https://example.com/post/${'文章'.repeat(150)}`
    const res = await postJson(w.relay, secret, {
      text: longLink,
      note: 'read later',
    })
    expect(res.status).toBe(202)
    const { share_id } = (await res.json()) as { share_id: string }
    expect(w.relay.runtime.store.appEventsAfter(0, 100).filter((f) => f.type === 'message.stored')).toMatchObject([
      { message: { text: 'read later', share_content: { text: longLink } } },
    ])
    const f = await w.bridge.expectFrame('share.item', () => true, { direction: 'in' })
    expect(f).toMatchObject({ share_id, token_id: token.id, token_label: 'iPhone' })
    expect(f.message).toMatchObject({
      thread_id: 'inbox',
      author: 'owner',
      via: 'share',
      text: 'read later',
      share_content: { text: longLink },
    })
    await w.bridge.close()
    const again = await kit(w.relay).bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
    bridges.push(again)
    const f2 = await again.expectFrame('share.item', () => true, { direction: 'in' })
    expect(f2.id).toBe(f.id)
    again.consume(f.id)
    await waitFor(() => !w.relay.runtime.store.outboxRow(f.id), 3000, 'share consumed')
  })
  it('a file without the files scope is 403; more than 4 files is refused', async () => {
    const w = await offline()
    const text = await mint(w.relay)
    const files = await mint(w.relay, ['text', 'files'], 'with files')
    const one = new FormData()
    one.append('file', new Blob([PNG as BlobPart], { type: 'image/png' }), 'a.png')
    expect((await post(w.relay, text.secret, one)).status).toBe(403)
    const many = new FormData()
    for (let i = 0; i < 5; i++) many.append('file', new Blob([PNG as BlobPart], { type: 'image/png' }), `a${i}.png`)
    expect((await post(w.relay, files.secret, many)).status).toBe(413)
  })
  it('10 per minute per IP is enforced before the token is looked up', async () => {
    const w = await offline()
    for (let i = 0; i < 10; i++) await postJson(w.relay, `talos_share_${'c'.repeat(43)}`, { text: 'x' })
    const res = await postJson(w.relay, `talos_share_${'c'.repeat(43)}`, { text: 'x' })
    expect(res.status).toBe(429)
  })

  it('shares have their own daily cap', async () => {
    const w = await offline()
    const { secret } = await mint(w.relay, ['text', 'files'])
    const db = w.relay.relay.services.db
    const add = db.prepare('insert into core_share_uploads (media_id, size, created_at) values (?, ?, ?)')
    add.run('old', 1, Date.now() - 86_401_000)
    add.run('today', 199 * 1024 * 1024, Date.now())
    w.relay.runtime.hub.sweep()
    expect(db.prepare('select media_id from core_share_uploads').pluck().all()).toEqual(['today'])
    const fd = new FormData()
    fd.append('file', new Blob([new Uint8Array(2 * 1024 * 1024) as BlobPart], { type: 'image/png' }), 'x.png')
    expect((await post(w.relay, secret, fd)).status).toBe(429)
  })
  it('multipart: traversal names are cut to a base name, MIME is sniffed not trusted, empty parts do not count', async () => {
    const w = await world()
    const { secret } = await mint(w.relay, ['text', 'files'])
    const fd = new FormData()
    fd.append('file', new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), '../../../etc/passwd.png')
    for (let i = 0; i < 50; i++) fd.append('file', new Blob([]), `empty${i}`)
    const res = await fetch(`${w.relay.httpBase}/api/share`, {
      method: 'POST',
      body: fd,
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(res.status).toBe(202)
    const f = await w.bridge.expectFrame('share.item', () => true, { direction: 'in' })
    const att = (f.message as { attachments: Array<{ name: string; mime: string }> }).attachments
    expect(att).toHaveLength(1)
    expect(att[0]?.name).toBe('passwd.png')
    expect(att[0]?.mime).toBe('text/html') // sniffed; /media serves it as an attachment under the sandbox CSP
  })
})
async function signed(r: TestRelay, method: string, path: string, body?: unknown) {
  const raw = body === undefined ? undefined : JSON.stringify(body)
  const authorization = await signBridgeHttp({
    privateKey: r.bridgeKey.privateKey,
    keyId: r.bridgeKey.keyId,
    method,
    pathWithQuery: path,
    ...(raw !== undefined ? { body: raw } : {}),
  })
  const send = (p = path) =>
    fetch(`${r.httpBase}${p}`, {
      method,
      ...(raw !== undefined ? { body: raw } : {}),
      headers: { authorization, ...(raw !== undefined ? { 'content-type': 'application/json' } : {}) },
    })
  return { send }
}

const mintBody = (over: Record<string, unknown> = {}) => ({
  label: 'iPhone (exported 2026-10-29)',
  device_id: DEV,
  scopes: ['text'],
  ...over,
})

async function bridgeMint(r: TestRelay, over: Record<string, unknown> = {}) {
  const res = await (await signed(r, 'POST', '/bridge/share/tokens', mintBody(over))).send()
  expect(res.status).toBe(200)
  return (await res.json()) as { token: { id: string; device_id: string; scopes: string[] }; secret: string }
}

it('a recorded signed DELETE replayed is 401 (nonce burned); a recorded signed POST replayed mints nothing', async () => {
  const { relay } = await offline()
  const a = await bridgeMint(relay)
  const del = await signed(relay, 'DELETE', `/bridge/share/tokens/${a.token.id}`)
  expect((await del.send()).status).toBe(204)
  expect((await del.send()).status).toBe(401)

  const post = await signed(relay, 'POST', '/bridge/share/tokens', mintBody())
  expect((await post.send()).status).toBe(200)
  expect((await post.send()).status).toBe(401)
})
it("a signature over token A's path does not revoke token B (the path is signed)", async () => {
  const { relay } = await offline()
  const a = await bridgeMint(relay)
  const b = await bridgeMint(relay)
  const forA = await signed(relay, 'DELETE', `/bridge/share/tokens/${a.token.id}`)
  expect((await forA.send(`/bridge/share/tokens/${b.token.id}`)).status).toBe(401)
  expect((await postJson(relay, b.secret, { text: 'hi' })).status).toBe(202)
})
it('a session (Settings cookie path) cannot reach the bridge routes', async () => {
  const { relay } = await offline()
  const a = await bridgeMint(relay)
  const res = await fetch(`${relay.httpBase}/bridge/share/tokens`, {
    method: 'POST',
    headers: { ...sess(), 'content-type': 'application/json' },
    body: JSON.stringify(mintBody()),
  })
  expect(res.status).toBe(401)
  const del = await fetch(`${relay.httpBase}/bridge/share/tokens/${a.token.id}`, {
    method: 'DELETE',
    headers: sess(),
  })
  expect(del.status).toBe(401)
})
it('device binding: unpinned, revoked and unknown devices are 403; a minted token dies when its device is revoked', async () => {
  const { relay } = await offline()
  addDevice(relay, 'd_unpinnedunpinnedunpi', { pinned: 0 })
  addDevice(relay, 'd_revokedrevokedrevoke', { revoked: 1 })
  for (const device_id of ['d_unpinnedunpinnedunpi', 'd_revokedrevokedrevoke', 'd_zzzzzzzzzzzzzzzzzzzz'])
    expect((await (await signed(relay, 'POST', '/bridge/share/tokens', mintBody({ device_id }))).send()).status).toBe(
      403,
    )
  const a = await bridgeMint(relay)
  expect(a.token.device_id).toBe(DEV)
  expect((await postJson(relay, a.secret, { text: 'hi' })).status).toBe(202)
  relay.relay.services.db.prepare('update auth_devices set revoked = 1 where id = ?').run(DEV)
  expect((await postJson(relay, a.secret, { text: 'hi' })).status).toBe(401)
})
it('disabling sharing blocks even signed requests from the Mac', async () => {
  const { relay } = await offline({ env: { SHARE_ENABLED: '0' } })
  expect((await (await signed(relay, 'POST', '/bridge/share/tokens', mintBody())).send()).status).toBe(404)
})
it('refuses privileged scopes or fields', async () => {
  const { relay } = await offline()
  const bad = [mintBody({ scopes: ['files'] }), mintBody({ scopes: ['text', 'owner'] }), mintBody({ trusted: true })]
  for (const b of bad) expect((await (await signed(relay, 'POST', '/bridge/share/tokens', b)).send()).status).toBe(400)
})
const KEY = '0f8fad5b-d9cb-469f-a165-70867728950e'
const photo = () => {
  const fd = new FormData()
  fd.append('file', new Blob([PNG as BlobPart], { type: 'image/png' }), 'shot.png')
  return fd
}

const count = (r: TestRelay, table: string) =>
  (r.relay.services.db.prepare(`select count(*) n from ${table}`).get() as { n: number }).n
const storedRows = (r: TestRelay) =>
  (
    r.relay.services.db.prepare("select count(*) n from core_events where type = 'message.stored'").get() as {
      n: number
    }
  ).n
describe('a volume low on space (#2327)', () => {
  it('a shared file is refused with 507 and nothing is kept; text still arrives; the same key works once there is room', async () => {
    const vol = { free: 64 * 1024 * 1024, total: 1024 ** 3 }
    const { relay: r } = await offline({ disk: () => vol })
    const { secret } = await mint(r, ['text', 'files'])
    const send = () => post(r, secret, photo(), { 'idempotency-key': KEY })
    const res = await send()
    expect(res.status).toBe(507)
    expect(await res.json()).toEqual(RELAY_STORAGE_LOW)
    expect(count(r, 'core_media')).toBe(0)
    expect((await postJson(r, secret, { text: 'just words' })).status).toBe(202)
    vol.free = 512 * 1024 * 1024
    expect((await send()).status).toBe(202)
    expect(count(r, 'core_media')).toBe(1)
  })
})

it('a failed Mac queue write leaves the key available for retry', async () => {
  const w = await offline()
  const { secret } = await mint(w.relay)
  vi.spyOn(w.relay.runtime.hub, 'toBridge').mockRejectedValueOnce(new Error('disk full'))
  expect((await postJson(w.relay, secret, { text: 'x' }, KEY)).status).toBe(500)
  expect(count(w.relay, 'core_share_keys')).toBe(0)
  // The owner's apps were already told about the first attempt (their copy commits before the Mac's), so the retry
  // adds a second Inbox row there. The Mac still gets exactly one share (docs/SHARE.md "Sending twice").
  expect(storedRows(w.relay)).toBe(1)
  const ok = await postJson(w.relay, secret, { text: 'x' }, KEY)
  expect(ok.status).toBe(202)
  expect(count(w.relay, "core_outbox where type = 'share.item'")).toBe(1)
  expect(storedRows(w.relay)).toBe(2)
})

it('concurrent shares with the same key land once per token', async () => {
  const { relay: r } = await offline()
  const a = await mint(r)
  const b = await mint(r)
  const app = buildApp(r.relay.services)
  const send = (secret: string) =>
    app.request('/api/share', {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'idempotency-key': KEY },
      body: JSON.stringify({ text: 'once' }),
    })
  const [first, second] = await Promise.all([send(a.secret), send(a.secret)])
  expect([first.status, second.status]).toEqual([202, 202])
  expect(await first.json()).toEqual(await second.json())
  expect(storedRows(r)).toBe(1)
  expect(count(r, "core_outbox where type = 'share.item'")).toBe(1)
  expect((await send(b.secret)).status).toBe(202)
  expect(storedRows(r)).toBe(2)
})
for (const target of ['token', 'device'])
  it(`revoking the ${target} during an upload blocks the share`, async () => {
    const { relay: r } = await offline()
    const { secret, token } = await mint(r)
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (target === 'token') {
            const del = await fetch(`${r.httpBase}/api/share/tokens/${token.id}`, { method: 'DELETE', headers: sess() })
            expect(del.status).toBe(204)
          } else r.relay.services.db.prepare('update auth_devices set revoked = 1 where id = ?').run(DEV)
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ text: 'too late' })))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const response = await buildApp(r.relay.services).request(
      new Request(`${r.httpBase}/api/share`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit),
    )
    expect(response.status).toBe(401)
    expect(storedRows(r)).toBe(0)
  })
