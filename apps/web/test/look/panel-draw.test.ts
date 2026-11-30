import type { MessageT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { INK, nameOnlyDraw, recentRows, rowsDraw, wrap } from '../../src/features/look/panelDraw.ts'

const msg = (
  seq: number | undefined,
  author: MessageT['author'],
  text: string,
  kind: MessageT['kind'] = 'text',
): MessageT =>
  ({
    id: `m${seq ?? 'x'}${text.length}`,
    thread_id: 'alpha',
    ...(seq !== undefined ? { seq } : {}),
    author,
    kind,
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-10-28T16:00:00.000Z',
  }) as MessageT

const store = [
  msg(1, 'owner', 'first'),
  msg(2, 'agent', 'second'),
  msg(3, 'owner', 'third'),
  msg(4, 'agent', 'fourth, not read yet'),
  msg(undefined, 'owner', 'being sent'),
  msg(undefined, 'agent', 'agent row with no seq'),
]
const fixed = (_font: string, s: string) => s.length * 10 // a 10 px character

describe('which messages a panel shows', () => {
  it('stops at the read mark: nothing the owner has not read, newest last', () => {
    const rows = recentRows(store, 3, 'Atlas')
    expect(rows.map((r) => r.text)).toEqual(['first', 'second', 'third', 'being sent'])
    expect(rows.map((r) => r.who)).toEqual(['You', 'Atlas', 'You', 'You'])
  })

  it('shows everything stored when the relay gave no read mark, and only the last few', () => {
    expect(recentRows(store, undefined, 'Atlas', 3).map((r) => r.text)).toEqual([
      'fourth, not read yet',
      'being sent',
      'agent row with no seq',
    ])
  })

  it('a thread with nothing stored has no rows (the panel then shows its name only)', () => {
    expect(recentRows(undefined, 5, 'Atlas')).toEqual([])
    expect(recentRows([], undefined, 'Atlas')).toEqual([])
  })

  it('names what has no text (a voice note, a file) instead of dropping the row', () => {
    const rows = recentRows([{ ...msg(1, 'agent', ''), kind: 'voice_note' } as MessageT], 9, 'Atlas')
    expect(rows).toEqual([{ who: 'Atlas', text: '(voice note)' }])
  })
})

describe('the lines a panel would draw', () => {
  it('wraps to the width', () => {
    expect(wrap('one two three four', 90, (s) => s.length * 10)).toEqual(['one two', 'three', 'four'])
    expect(wrap('a\nb', 500, (s) => s.length * 10)).toEqual(['a', 'b'])
  })

  it('draws the title bar first and the newest message at the bottom, in the app mono font', () => {
    const d = rowsDraw(
      'Alpha',
      [
        { who: 'You', text: 'hello' },
        { who: 'Atlas', text: 'hi there' },
      ],
      fixed,
    )
    const texts = d.ops.filter((o) => o.k === 'text')
    expect(texts[0]).toMatchObject({ text: 'Alpha' })
    expect(texts.every((t) => t.k === 'text' && /JetBrains Mono/.test(t.font))).toBe(true)
    const order = texts.map((t) => (t.k === 'text' ? t.text : ''))
    expect(order.slice(1)).toEqual(['You', 'hello', 'Atlas', 'hi there'])
    const ys = texts.map((t) => (t.k === 'text' ? t.y : 0))
    expect(ys.slice(1)).toEqual([...ys.slice(1)].sort((a, b) => a - b)) // top to bottom
    expect(ys[0]).toBeLessThan(ys[1] as number) // the title above them all
    expect(Math.max(...ys)).toBeLessThanOrEqual(d.h)
  })

  it('drops the oldest rows that do not fit under the title bar', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ who: 'You', text: `row number ${i}` }))
    const texts = rowsDraw('Alpha', rows, fixed).ops.flatMap((o) => (o.k === 'text' ? [o.text] : []))
    expect(texts).toContain('row number 39')
    expect(texts).not.toContain('row number 0')
  })

  it('a name-only panel is readable on the jar in a wide shot: Cinzel Black, bright, not the dim small mono', () => {
    const t = nameOnlyDraw('Beta').ops.find((o) => o.k === 'text')
    expect(t && t.k === 'text' && t.font).toContain('Cinzel')
    expect(t && t.k === 'text' && Number(/(\d+)px/.exec(t.font)?.[1])).toBeGreaterThanOrEqual(56)
    expect(t && t.k === 'text' && t.color).toBe(INK.text)
  })

  it('a panel with only a name draws that name and nothing from any message', () => {
    const d = nameOnlyDraw('Beta')
    expect(d.ops.filter((o) => o.k === 'text').map((o) => (o.k === 'text' ? o.text : ''))).toEqual(['BETA'])
    expect(nameOnlyDraw(null).ops.some((o) => o.k === 'text')).toBe(false)
    expect(
      nameOnlyDraw('a-very-very-long-thread-name-indeed')?.ops.some((o) => o.k === 'text' && o.text.endsWith('…')),
    ).toBe(true)
  })
})
