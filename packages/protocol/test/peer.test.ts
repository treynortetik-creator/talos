import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig, parsePeerMessage, stripDeviceHidden } from '../src/index.ts'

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
