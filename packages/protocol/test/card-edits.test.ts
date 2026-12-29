import { describe, expect, it } from 'vitest'
import {
  applyCardEdits,
  bindingFrom,
  Card,
  type CardBinding,
  checkEditAllowed,
  editedHash,
  payloadHash,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const base = Card.parse((loadFixtures()['card.create'] as { card: unknown }).card)
const emailCard = Card.parse({
  ...base,
  kind: 'email',
  fields: [
    { key: 'to', label: 'To', value: 'a@example.com', editable: true },
    { key: 'cc', label: 'Cc', value: '', editable: true },
    { key: 'subject', label: 'Subject', value: 'Hello', editable: false },
  ],
})
const binding = bindingFrom(emailCard)

describe('applyCardEdits / editedHash (vectors)', () => {
  it('editedHash is independent of the order of the edited list and equals payloadHash of the result', () => {
    const a = editedHash(binding, {
      fields: [
        { key: 'to', value: 'x@example.com' },
        { key: 'cc', value: 'y@example.com' },
      ],
    })
    const b = editedHash(binding, {
      fields: [
        { key: 'cc', value: 'y@example.com' },
        { key: 'to', value: 'x@example.com' },
      ],
    })
    expect(a).toBe(b)
    expect(a).toBe(
      payloadHash(
        applyCardEdits(binding, {
          fields: [
            { key: 'to', value: 'x@example.com' },
            { key: 'cc', value: 'y@example.com' },
          ],
        }),
      ),
    )
    expect(a).not.toBe(payloadHash(binding))
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('checkEditAllowed', () => {
  it.each([
    ['a non-editable field', { fields: [{ key: 'subject', value: 'x' }] }],
    ['an unknown field', { fields: [{ key: 'nope', value: 'x' }] }],
    [
      'a duplicate field',
      {
        fields: [
          { key: 'to', value: 'x' },
          { key: 'to', value: 'y' },
        ],
      },
    ],
    ['an empty edit', { fields: [] }],
  ])('forbids %s', (_n, edited) => {
    expect(checkEditAllowed(binding, edited)).toMatchObject({ ok: false, code: 'card_edit_forbidden' })
  })
  it('forbids a body edit for kinds other than email, message and publish', () => {
    const deploy: CardBinding = { ...binding, kind: 'deploy' }
    expect(checkEditAllowed(deploy, { fields: [], body: 'x' })).toMatchObject({
      ok: false,
      code: 'card_edit_forbidden',
    })
    for (const kind of ['email', 'message', 'publish'] as const) {
      expect(checkEditAllowed({ ...binding, kind }, { fields: [], body: 'x' })).toEqual({ ok: true })
    }
  })
})

// A card that repeats a field key (Phase 5 audit): an edit of the editable copy must never reach a read-only field with the
// same key, because the owner approves the read-only text as shown. New cards with a repeated key are refused; an older stored
// one is still safe to edit.
describe('a repeated field key', () => {
  const dup = bindingFrom(
    Card.parse({
      ...base,
      kind: 'email',
      fields: [
        { key: 'to', label: 'To (as approved)', value: 'a@example.com', editable: false },
        { key: 'to', label: 'To', value: 'a@example.com', editable: true },
        { key: 'subject', label: 'Subject', value: 'Hello', editable: false },
      ],
    }),
  )
  it('forbids an edit whose key names two editable fields (which one was meant cannot be told)', () => {
    const twoEditable: CardBinding = {
      ...dup,
      fields: dup.fields.map((f) => (f.key === 'to' ? { ...f, editable: true } : f)),
    }
    expect(checkEditAllowed(twoEditable, { fields: [{ key: 'to', value: 'x' }] })).toMatchObject({
      ok: false,
      code: 'card_edit_forbidden',
    })
  })
})

describe('allow_edit lives in the binding', () => {
  it('flipping it changes the hash and turns every edit into card_edit_forbidden', () => {
    const off = { ...binding, allow_edit: false }
    expect(payloadHash(off)).not.toBe(payloadHash(binding))
    expect(checkEditAllowed(off, { fields: [{ key: 'to', value: 'x' }] })).toMatchObject({
      ok: false,
      code: 'card_edit_forbidden',
    })
  })
})
