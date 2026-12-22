import { describe, expect, it } from 'vitest'
import { sentConfigWithDefaults } from '../src/index.ts'

describe('sentConfigWithDefaults', () => {
  it('keeps what was sent, at every depth, and adds only what the sender left out', () => {
    const sent = { rev: 2, newer: 1, a: { x: 1, newer: 2 }, list: [{ id: 'a', newer: 3 }], theme: 'newer', off: null }
    const parsed = { rev: 2, a: { x: 1, y: 'default' }, list: [{ id: 'a', z: 0 }], theme: undefined, off: 5, d: [] }
    expect(sentConfigWithDefaults(sent, parsed)).toEqual({
      rev: 2,
      newer: 1,
      a: { x: 1, newer: 2, y: 'default' },
      list: [{ id: 'a', newer: 3, z: 0 }],
      theme: 'newer',
      off: null,
      d: [],
    })
  })

  it('a list whose parse dropped entries is left as sent, never mixed up', () => {
    const sent = { list: [{ id: 'newer-kind' }, { id: 'b' }] }
    expect(sentConfigWithDefaults(sent, { list: [{ id: 'b', z: 0 }] } as never)).toEqual(sent)
  })
})
