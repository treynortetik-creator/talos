import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  CONSUMABLE_FRAME_TYPES,
  DIRECTION_TYPES,
  DURABLE_FRAME_TYPES,
  PEER_DAILY_CAP_MAX,
  PeerCreate,
  PeerCreated,
  PeerList,
  PeerMessageFrame,
  PeerRotated,
  parsePeerMessage,
  stripDeviceHidden,
} from '../src/index.ts'

type Vec = { name: string; ok: boolean; reason: string; body?: unknown; body_json?: string }
const vectors = (
  JSON.parse(readFileSync(new URL('../fixtures/peer-message/vectors.json', import.meta.url), 'utf8')) as {
    cases: Vec[]
  }
).cases

describe('PeerMessage vectors', () => {
  for (const v of vectors)
    it(`${v.ok ? 'accepts' : 'refuses'}: ${v.name}`, () => {
      expect(parsePeerMessage(v.body_json !== undefined ? JSON.parse(v.body_json) : v.body).success, v.reason).toBe(
        v.ok,
      )
    })
})

describe('peers in config', () => {
  const parse = (extra: Record<string, unknown>) => AgentConfig.parse({ ...defaultConfig, ...extra })
  it('a bad entry is dropped, the good ones and the whole config survive', () => {
    const cfg = parse({
      peers: [
        { name: 'work', url: 'https://relay.example.com/a' },
        { name: 'Bad Name', url: 'https://relay.example.com/b' },
        { name: 'ftp', url: 'ftp://relay.example.com/c' },
        { name: 'big', url: 'https://relay.example.com/d', daily_cap: 501 },
        'nonsense',
        null,
      ],
    })
    expect(cfg.peers.map((p) => p.name)).toEqual(['work'])
    expect(parse({ peers: 'nope' }).peers).toEqual([])
    expect(parse({ peers: { name: 'x' } }).peers).toEqual([])
  })
  it('a peer URL must be https', () => {
    const cfg = parse({
      peers: [
        { name: 'plain', url: 'http://relay.example.com/a' },
        { name: 'secure', url: 'https://relay.example.com/b' },
      ],
    })
    expect(cfg.peers.map((p) => p.name)).toEqual(['secure'])
  })
  it('the name of a dropped entry stays taken: a later entry cannot take it over', () => {
    const cfg = parse({
      peers: [
        { name: 'work', url: 'ftp://bad.example.com/a' },
        { name: 'work', url: 'https://relay.example.com/b' },
        { name: 'other', url: 'https://relay.example.com/c' },
      ],
    })
    expect(cfg.peers.map((p) => p.name)).toEqual(['other'])
  })
  it('stripDeviceHidden removes peers (the URL may carry a token)', () => {
    const out = stripDeviceHidden({
      rev: 1,
      peers: [{ name: 'work', url: 'https://relay.example.com/t0k3n' }],
    }) as Record<string, unknown>
    expect(out).not.toHaveProperty('peers')
    expect(JSON.stringify(out)).not.toContain('t0k3n')
  })
})

describe('the peer setup routes (the Mac to its own relay)', () => {
  const conn = 'cn_8fK2aBcDeFgHiJkLmNoPqR'
  it('PeerCreate: a name, an optional daily cap from 1 to the maximum, nothing else', () => {
    expect(PeerCreate.safeParse({ name: 'work' }).success).toBe(true)
    expect(PeerCreate.safeParse({ name: 'work', daily_cap: 1 }).success).toBe(true)
    expect(PeerCreate.safeParse({ name: 'work', daily_cap: PEER_DAILY_CAP_MAX }).success).toBe(true)
    for (const bad of [
      { name: 'work', daily_cap: 0 },
      { name: 'work', daily_cap: PEER_DAILY_CAP_MAX + 1 },
      { name: 'work', daily_cap: 2.5 },
      { name: 'owner' },
      { name: 'work', url: 'https://example.com' },
      {},
    ])
      expect(PeerCreate.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })
  it('PeerCreated: the connection, the url and the secret; PeerList carries no secret field at all', () => {
    const ok = { conn_id: conn, inbox_url: `https://relay.example.com/hook/peer/${conn}`, secret: 'whsec_x' }
    expect(PeerCreated.safeParse(ok).success).toBe(true)
    expect(PeerCreated.safeParse({ ...ok, inbox_url: 'ftp://relay.example.com/x' }).success).toBe(false)
    const row = {
      conn_id: conn,
      name: 'work',
      daily_cap: 50,
      created_at: '2026-11-18T12:00:00.000Z',
      received_today: 0,
    }
    expect(PeerList.safeParse([row]).success).toBe(true)
    expect(PeerList.safeParse([{ ...row, secret: 'whsec_x' }]).success).toBe(false)
    expect(PeerRotated.safeParse({ secret: 'whsec_x' }).success).toBe(true)
  })
})

describe('the peer.message frame', () => {
  const msg = {
    v: 1,
    id: 'msg_01HZX3K9M2Q4R5T6V7W8Y9ABCD',
    from: 'home',
    text: 'hello',
    chain: 0,
    from_peer_task: false,
    sent_at: '2026-11-18T10:00:00.000Z',
  }
  const frame = {
    v: 1,
    type: 'peer.message',
    id: '01JBF3V7Q8K2M4N6P8R0S2T4AA',
    ts: '2026-11-18T10:00:01.000Z',
    conn_id: 'cn_8fK2aBcDeFgHiJkLmNoPqR',
    peer: 'work',
    msg,
    received_at: '2026-11-18T10:00:01.000Z',
  }
  it('is relay -> bridge only, durable and consumable', () => {
    expect(DIRECTION_TYPES.relay_to_bridge).toContain('peer.message')
    expect(DIRECTION_TYPES.relay_to_app).not.toContain('peer.message')
    expect(DIRECTION_TYPES.app_to_relay).not.toContain('peer.message')
    expect(DIRECTION_TYPES.bridge_to_relay).not.toContain('peer.message')
    expect(DURABLE_FRAME_TYPES).toContain('peer.message')
    expect(CONSUMABLE_FRAME_TYPES).toContain('peer.message')
  })
  it('refuses a message that is not a PeerMessage, a reserved connection name and a missing connection', () => {
    expect(PeerMessageFrame.safeParse({ ...frame, msg: { ...msg, text: 'a\u202eb' } }).success).toBe(false)
    expect(PeerMessageFrame.safeParse({ ...frame, msg: { ...msg, extra: 1 } }).success).toBe(false)
    expect(PeerMessageFrame.safeParse({ ...frame, peer: 'owner' }).success).toBe(false)
    const { conn_id: _c, ...noConn } = frame
    expect(PeerMessageFrame.safeParse(noConn).success).toBe(false)
  })
})
