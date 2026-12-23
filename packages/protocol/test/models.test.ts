import { describe, expect, it } from 'vitest'
import {
  AgentConfig,
  bindingFrom,
  Card,
  CardBinding,
  HttpsUrl,
  isBodyEditable,
  payloadHash,
  validateAgentConfig,
} from '../src/index.ts'
import { loadExample, loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const card = (fixtures['card.create'] as { card: unknown }).card

describe('ids', () => {
  it('HttpsUrl rejects javascript: and data:', () => {
    expect(HttpsUrl.safeParse('https://example.com/x').success).toBe(true)
    expect(HttpsUrl.safeParse('http://example.com/x').success).toBe(true)
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com', 'JAVASCRIPT:alert(1)'])
      expect(HttpsUrl.safeParse(bad).success, bad).toBe(false)
  })
  it('HttpsUrl rejects whitespace, control characters and smuggled second URLs, and stores the normalized href', () => {
    for (const bad of [
      ' https://x.com',
      'https://x.com ',
      'https://x.com\njavascript:1',
      'https://x.com\t',
      'https://x.com/\u0000',
      'vbscript:1',
      'https://',
      'not a url',
    ]) {
      expect(HttpsUrl.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
    expect(HttpsUrl.parse('https://example.com')).toBe('https://example.com/')
    expect(HttpsUrl.parse('HTTPS://Example.com/a b'.replace(' ', '%20'))).toBe('https://example.com/a%20b')
  })
})

describe('cards', () => {
  it('fixture card parses and its payload_hash equals payloadHash(bindingFrom(card))', () => {
    const c = Card.parse(card)
    expect(c.payload_hash).toBe(payloadHash(bindingFrom(c)))
    expect(CardBinding.safeParse(bindingFrom(c)).success).toBe(true)
  })
  it('result.ran reads true, false and "unknown"; a value nobody knows reads as unset, not as a bad card', () => {
    const at = '2026-11-02T10:00:00.000Z'
    for (const ran of [true, false, 'unknown'] as const)
      expect(Card.parse({ ...(card as object), result: { ok: false, text: 't', at, ran } }).result?.ran).toBe(ran)
    expect(
      Card.parse({ ...(card as object), result: { ok: false, text: 't', at, ran: 'maybe' } }).result?.ran,
    ).toBeUndefined()
    expect(Card.parse({ ...(card as object), result: { ok: false, text: 't', at } }).result?.ran).toBeUndefined()
  })
  it('the hash changes when anything the owner sees changes', () => {
    const c = Card.parse(card)
    const h = payloadHash(bindingFrom(c))
    for (const edit of [
      { title: 'x' },
      { body: 'x' },
      { warning: 'x' },
      { primary_label: 'Send' },
      { kill_label: 'Kill x' },
      { risk: 'low' as const },
      { payload: { a: 1 } },
      { fields: [{ key: 'k', label: 'K', value: 'v', editable: true, multiline: false }] },
    ]) {
      expect(payloadHash(bindingFrom({ ...c, ...edit })), JSON.stringify(edit)).not.toBe(h)
    }
  })
  it('L3: the hash covers allow_edit, allow_revise, origin and attachment kind (a relay cannot flip them unseen)', () => {
    const att = {
      media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      kind: 'image' as const,
      role: 'attachment' as const,
      mime: 'image/png',
      name: 'a.png',
      size: 1,
      sha256: 'a'.repeat(64),
    }
    const c = Card.parse({ ...(card as object), attachments: [att] })
    const h = payloadHash(bindingFrom(c))
    expect(payloadHash(bindingFrom({ ...c, allow_edit: !c.allow_edit }))).not.toBe(h)
    expect(payloadHash(bindingFrom({ ...c, allow_revise: !c.allow_revise }))).not.toBe(h)
    expect(payloadHash(bindingFrom({ ...c, origin: c.origin === 'chat' ? 'background' : 'chat' }))).not.toBe(h)
    expect(payloadHash(bindingFrom({ ...c, attachments: [{ ...att, kind: 'file' }] }))).not.toBe(h)
    const b = bindingFrom(c)
    expect(b).toMatchObject({ allow_edit: c.allow_edit, allow_revise: c.allow_revise, origin: c.origin })
    expect(b.attachments[0]).toMatchObject({ kind: 'image' })
    expect(CardBinding.safeParse(b).success).toBe(true)
  })
  it('the hash ignores state and other non-rendered fields', () => {
    const c = Card.parse(card)
    expect(payloadHash(bindingFrom({ ...c, state: 'done' }))).toBe(payloadHash(bindingFrom(c)))
  })
  it('body is editable iff allow_edit and kind is email, message or publish', () => {
    expect(isBodyEditable({ allow_edit: true, kind: 'email' })).toBe(true)
    expect(isBodyEditable({ allow_edit: true, kind: 'publish' })).toBe(true)
    expect(isBodyEditable({ allow_edit: false, kind: 'email' })).toBe(false)
    expect(isBodyEditable({ allow_edit: true, kind: 'deploy' })).toBe(false)
  })
})

describe('config and examples', () => {
  for (const name of ['default', 'five-threads'] as const) {
    it(`examples/config.${name}.json is a valid, self-consistent AgentConfig`, () => {
      const raw = loadExample(name) as Record<string, unknown>
      const parsed = AgentConfig.parse(raw)
      expect(validateAgentConfig(parsed)).toEqual([])
      // The example files carry every field, so loading adds and drops nothing.
      expect(JSON.parse(JSON.stringify(parsed))).toEqual(raw)
    })
  }
  it('rejects a bad zone, a bad HH:MM and a missing inbox', () => {
    const raw = loadExample('default')
    expect(AgentConfig.safeParse({ ...raw, timezone: 'Nowhere/Land' }).success).toBe(false)
    expect(AgentConfig.safeParse({ ...raw, quiet_window: { start: '25:00', end: '06:00' } }).success).toBe(false)
    const noInbox = AgentConfig.parse({ ...raw, threads: [raw.threads[0]] })
    expect(validateAgentConfig(noInbox)).toContain("threads must contain the system thread 'inbox'")
  })
  it('an old config with the removed mirror setting and per-thread mirror field still loads, and both are stripped', () => {
    const raw = loadExample('default')
    const old = {
      ...raw,
      mirror: { telegram: 'on', telegram_chat_id: '12345' },
      threads: raw.threads.map((t: Record<string, unknown>) => ({ ...t, mirror: false })),
    }
    const r = AgentConfig.safeParse(old)
    expect(r.success).toBe(true)
    if (!r.success) return
    expect(r.data).not.toHaveProperty('mirror')
    for (const t of r.data.threads) expect(t).not.toHaveProperty('mirror')
    expect(JSON.stringify(r.data)).not.toMatch(/mirror|telegram|12345/)
  })
})
