// The text-delta coalescer (src/sdk-thread/text-coalescer.ts): many small streamed deltas become few updates, on the testkit's fake clock.
import { describe, expect, it } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { makeTextCoalescer, type TextUpdate } from '../../src/sdk-thread/text-coalescer.ts'

function setup(flushMs = 50) {
  const clock = fakeClock()
  const updates: TextUpdate[] = []
  const c = makeTextCoalescer({ flushMs, onUpdate: (u) => updates.push(u), clock })
  return { clock, updates, c }
}
const a = (turnId: string, itemId: string, delta: string) => ({ turnId, itemId, delta })

describe('text coalescer', () => {
  it('turns many deltas inside one window into one update that holds the text so far', () => {
    const { clock, updates, c } = setup()
    for (const d of ['He', 'llo', ', ', 'world']) {
      c.append(a('t1', 'i1', d))
      clock.advance(5)
    }
    expect(updates).toEqual([])
    clock.advance(50)
    expect(updates).toEqual([{ turnId: 't1', itemId: 'i1', text: 'Hello, world', completed: false }])
  })

  it('sends nothing more when nothing changed, and the next window sends the whole text again', () => {
    const { clock, updates, c } = setup()
    c.append(a('t1', 'i1', 'ab'))
    clock.advance(50)
    clock.advance(500)
    expect(updates).toHaveLength(1)
    c.append(a('t1', 'i1', 'cd'))
    clock.advance(50)
    expect(updates.map((u) => u.text)).toEqual(['ab', 'abcd'])
  })

  it('ignores an empty delta (no timer, no update)', () => {
    const { clock, updates, c } = setup()
    c.append(a('t1', 'i1', ''))
    expect(clock.pending).toBe(0)
    clock.advance(1000)
    expect(updates).toEqual([])
  })

  it('complete flushes at once, marks the update completed and returns the text', () => {
    const { clock, updates, c } = setup()
    c.append(a('t1', 'i1', 'abc'))
    expect(c.complete({ turnId: 't1', itemId: 'i1' })).toBe('abc')
    expect(updates).toEqual([{ turnId: 't1', itemId: 'i1', text: 'abc', completed: true }])
    clock.advance(1000) // the buffer is gone: the timer sends nothing
    expect(updates).toHaveLength(1)
  })

  it('finalText wins over what was buffered', () => {
    const { updates, c } = setup()
    c.append(a('t1', 'i1', 'partial'))
    expect(c.complete({ turnId: 't1', itemId: 'i1', finalText: 'the whole answer' })).toBe('the whole answer')
    expect(updates).toEqual([{ turnId: 't1', itemId: 'i1', text: 'the whole answer', completed: true }])
  })

  it('flushTurn completes only that turn', () => {
    const { clock, updates, c } = setup()
    c.append(a('t1', 'i1', 'one'))
    c.append(a('t2', 'i1', 'two'))
    c.flushTurn('t1')
    expect(updates).toEqual([{ turnId: 't1', itemId: 'i1', text: 'one', completed: true }])
    clock.advance(50) // t2 is still buffered and goes out on the timer
    expect(updates[1]).toEqual({ turnId: 't2', itemId: 'i1', text: 'two', completed: false })
    c.flushTurn('t1') // already gone
    expect(updates).toHaveLength(2)
  })

  it('keeps two interleaved items apart', () => {
    const { clock, updates, c } = setup()
    c.append(a('t1', 'x', 'A'))
    c.append(a('t1', 'y', 'B'))
    c.append(a('t1', 'x', 'a'))
    c.append(a('t1', 'y', 'b'))
    clock.advance(50)
    expect(updates).toEqual([
      { turnId: 't1', itemId: 'x', text: 'Aa', completed: false },
      { turnId: 't1', itemId: 'y', text: 'Bb', completed: false },
    ])
    expect(c.complete({ turnId: 't1', itemId: 'x' })).toBe('Aa')
    expect(c.complete({ turnId: 't1', itemId: 'y' })).toBe('Bb')
  })

  it('keeps ids that only look alike apart', () => {
    const { updates, c } = setup()
    c.append(a('t', 'u\u0000v', '1'))
    c.append(a('t\u0000u', 'v', '2'))
    c.flushTurn('t')
    expect(updates.map((u) => u.text)).toEqual(['1'])
  })

  it('close stops the timer: no update after it, and later calls do nothing', () => {
    const { clock, updates, c } = setup()
    c.append(a('t1', 'i1', 'abc'))
    c.close()
    expect(clock.pending).toBe(0)
    clock.advance(1000)
    c.append(a('t1', 'i1', 'def'))
    c.flushTurn('t1')
    expect(c.complete({ turnId: 't1', itemId: 'i1', finalText: 'z' })).toBe('z')
    expect(clock.pending).toBe(0)
    expect(updates).toEqual([])
  })

  it('an empty complete sends a completed update by default and nothing with emitEmpty false', () => {
    const { updates, c } = setup()
    expect(c.complete({ turnId: 't1', itemId: 'i1' })).toBe('')
    expect(updates).toEqual([{ turnId: 't1', itemId: 'i1', text: '', completed: true }])
    expect(c.complete({ turnId: 't1', itemId: 'i2', emitEmpty: false })).toBe('')
    expect(updates).toHaveLength(1)
    expect(c.complete({ turnId: 't1', itemId: 'i3', emitEmpty: false, finalText: 'x' })).toBe('x')
    expect(updates).toHaveLength(2)
  })

  it('a failing onUpdate does not stop later windows', () => {
    const clock = fakeClock()
    const seen: string[] = []
    let boom = true
    const c = makeTextCoalescer({
      flushMs: 10,
      clock,
      onUpdate: (u) => {
        if (boom) {
          boom = false
          throw new Error('listener failed')
        }
        seen.push(u.text)
      },
    })
    c.append(a('t', 'i', 'a'))
    expect(() => clock.advance(10)).toThrow('listener failed')
    c.append(a('t', 'i', 'b'))
    clock.advance(10)
    expect(seen).toEqual(['ab'])
  })
})
