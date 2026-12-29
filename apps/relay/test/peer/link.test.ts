// One-paste link, relay side: mint (the Mac's signed route), redeem (anyone, with the code), collect (the Mac's signed route).
import { PEER_LINK_TTL_MS, parsePeerLinkCode, peerInboxUrl } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { type PeerWorld, peerWorld } from './helpers.ts'

vi.setConfig({ testTimeout: 30_000 })
let w: PeerWorld | null = null
afterEach(async () => {
  await w?.r.stop()
  w = null
})
const world = async (env: Record<string, string> = {}) => (w = await peerWorld(env))

const BACK_CONN = 'cn_BBBBBBBBBBBBBBBBBBBBBB'
const BACK_URL = peerInboxUrl('https://b.example.com', BACK_CONN)
const BACK_SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`
const back = { url: BACK_URL, secret: BACK_SECRET }

async function mint(x: PeerWorld, name = 'work') {
  const res = await x.mac('POST', `/bridge/peers/${name}/link`, {})
  return res
}
async function minted(x: PeerWorld, name = 'work') {
  const c = await x.create(name)
  const res = await mint(x, name)
  expect(res.status).toBe(200)
  const { code } = (await res.json()) as { code: string }
  const p = parsePeerLinkCode(code)
  if (!p.ok) throw new Error('bad code')
  return { c, code, ...p.value }
}
const redeem = (x: PeerWorld, body: unknown) =>
  fetch(`${x.r.httpBase}/peer-link/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
const links = (x: PeerWorld) =>
  x.r.relay.services.db.prepare('select * from hooks_peer_links').all() as Array<Record<string, unknown>>

describe('mint', () => {
  it('needs the bridge signature and a known peer', async () => {
    const x = await world()
    await x.create('work')
    const anon = await fetch(`${x.r.httpBase}/bridge/peers/work/link`, { method: 'POST', body: '{}' })
    expect(anon.status).toBe(401)
    expect((await mint(x, 'nobody')).status).toBe(404)
  })
})

describe('redeem and collect', () => {
  it('round trip: redeem gives A secret once, collect gives B url and secret once', async () => {
    const x = await world()
    const m = await minted(x)
    const res = await redeem(x, { conn_id: m.conn_id, token: m.token, back })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { secret: string }
    expect(body).toEqual({ secret: m.c.secret }) // the connection's own secret, nothing else (no name)
    expect(res.headers.get('cache-control')).toBe('no-store')
    // the stored back secret is encrypted
    expect(Buffer.from(links(x)[0]?.back_secret_enc as Buffer).includes(BACK_SECRET)).toBe(false)
    const g = await x.mac('GET', '/bridge/peers/work/link')
    expect(g.status).toBe(200)
    expect(await g.json()).toEqual({ state: 'redeemed', back_url: BACK_URL, back_secret: BACK_SECRET })
    // once: the ciphertext is gone and the state is collected
    expect(links(x)[0]).toMatchObject({ state: 'collected', back_secret_enc: null })
    const again = await x.mac('GET', '/bridge/peers/work/link')
    expect(await again.json()).toEqual({ state: 'collected' })
  })
  it('two concurrent redeems: exactly one wins', async () => {
    const x = await world()
    const m = await minted(x)
    const all = await Promise.all(
      Array.from({ length: 2 }, () => redeem(x, { conn_id: m.conn_id, token: m.token, back })),
    )
    expect(all.filter((r) => r.status === 200)).toHaveLength(1)
    expect(all.filter((r) => r.status === 404)).toHaveLength(1)
  })
  it('expires after 15 minutes', async () => {
    const x = await world()
    const m = await minted(x)
    x.clock.set(x.clock.now() + PEER_LINK_TTL_MS + 1)
    const res = await redeem(x, { conn_id: m.conn_id, token: m.token, back })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'link_unusable' })
  })
  it('a bad back.url or secret is refused and leaves the code open', async () => {
    const x = await world()
    const m = await minted(x)
    const bads = [
      { url: `http://b.example.com/hook/peer/${BACK_CONN}`, secret: BACK_SECRET },
      { url: `https://127.0.0.1/hook/peer/${BACK_CONN}`, secret: BACK_SECRET },
      { url: BACK_URL, secret: 'whsec_short' },
    ]
    for (const b of bads) {
      const res = await redeem(x, { conn_id: m.conn_id, token: m.token, back: b })
      expect([400, 404], JSON.stringify(b)).toContain(res.status)
    }
    expect(links(x)[0]?.state).toBe('open')
    // wait out the bucket: bad bodies count as failures, so a fresh minute
    x.clock.advance(61_000)
    expect((await redeem(x, { conn_id: m.conn_id, token: m.token, back })).status).toBe(200)
  })
  it('wrong tokens charge the bucket; once over, even the right code is refused 429 until the minute passes', async () => {
    const x = await world()
    const m = await minted(x)
    let last = 0
    for (let i = 0; i < 25; i++) {
      last = (await redeem(x, { conn_id: m.conn_id, token: 'C'.repeat(43), back })).status
      if (last === 429) break
    }
    expect(last).toBe(429)
    expect((await redeem(x, { conn_id: m.conn_id, token: m.token, back })).status).toBe(429)
    expect(links(x)[0]?.state).toBe('open')
    x.clock.advance(61_000)
    expect((await redeem(x, { conn_id: m.conn_id, token: m.token, back })).status).toBe(200)
  })
  it('never logs the token', async () => {
    const lines: string[] = []
    const mk = (): Logger => {
      const f = (...a: unknown[]) => void lines.push(JSON.stringify(a))
      return { debug: f, info: f, warn: f, error: f, child: mk } as unknown as Logger
    }
    w = await peerWorld({}, mk())
    const m = await minted(w)
    await redeem(w, { conn_id: m.conn_id, token: 'D'.repeat(43), back })
    await redeem(w, { conn_id: m.conn_id, token: m.token, back })
    await redeem(w, { conn_id: m.conn_id, token: m.token, back })
    const all = lines.join('\n')
    expect(all).not.toContain(m.token)
    expect(all).not.toContain(BACK_SECRET)
  })
})
describe('a code used twice', () => {
  it('is told to the Mac even after a newer code was made', async () => {
    const x = await world()
    const first = await minted(x)
    const use = { conn_id: first.conn_id, token: first.token, back }
    expect((await redeem(x, use)).status).toBe(200)
    await x.mac('GET', '/bridge/peers/work/link') // the Mac collects it
    await mint(x)
    expect((await redeem(x, use)).status).toBe(404)
    expect(await (await x.mac('GET', '/bridge/peers/work/link')).json()).toMatchObject({
      state: 'open',
      replayed: true,
    })
  })
})
