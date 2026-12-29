import { describe, expect, it } from 'vitest'
import { bindingFrom, Card, CardBinding, HttpsUrl, payloadHash } from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const card = (fixtures['card.create'] as { card: unknown }).card

describe('ids', () => {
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
})
