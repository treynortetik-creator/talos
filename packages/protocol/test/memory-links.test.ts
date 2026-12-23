// The one rule for links in a note, shared by the bridge and the app: what is code, what is a link, how the app pairs its
// reading with the Mac's list, and that a hostile note costs time in proportion to its size.
import { describe, expect, test } from 'vitest'
import { planLinks, scanLinks } from '../src/memory-links.ts'

const names = (t: string) => scanLinks(t).map((l) => `${l.kind === 'wiki' ? 'w' : 'r'}:${l.target}`)

describe('what is code', () => {
  test('inline spans: same-length run closes; other lengths do not; an escaped tick is plain', () => {
    expect(names('`[[A]]` [[B]] ``[[C]] ` x`` [[D]]')).toEqual(['w:B', 'w:D'])
    expect(names('``a ` [[A]] `` [[B]]')).toEqual(['w:B'])
    expect(names('``a ` b [[A]] c [[B]]')).toEqual(['w:A', 'w:B'])
    expect(names('a \\` [[A]] \\` `[[B]]` [[C]]')).toEqual(['w:A', 'w:C'])
    expect(names('`a` [[A]] `b` [[B]] `c')).toEqual(['w:A', 'w:B'])
  })
  test('fences: unclosed runs to the end, longer fences hold shorter ones, a shorter closer does not close', () => {
    expect(names('[[A]]\n```\n[[B]]\n')).toEqual(['w:A'])
    expect(names('````\n```\n[[B]]\n```\n````\n[[A]]')).toEqual(['w:A'])
    expect(names('~~~\n[[B]]\n```\n[[C]]\n~~~\n[[A]]')).toEqual(['w:A'])
    expect(names('```md\n[[B]]\n``\n[[C]]\n```\n[[A]]')).toEqual(['w:A'])
    expect(names('``` x`y\n[[A]]\n')).toEqual(['w:A']) // a backtick in the info string: not a fence, so plain text
  })
})

describe('what is a link, and in what order', () => {
  test('order is first appearance across both kinds, not wiki-then-relative', () => {
    expect(names('[x](a.md) `c` [[b|x]]')).toEqual(['r:a.md', 'w:b'])
    expect(names('[[b|x]] [x](a.md) [[b|x]] [x](a.md)')).toEqual(['w:b', 'r:a.md'])
  })
})

describe('pairing the app’s reading with the Mac’s list', () => {
  const entry = (text: string, path: string | null) => ({ text, path })
  test('the same scanner on both sides: positional, repeats share an entry', () => {
    const t = '[x](a.md) `c` [[b|x]] [x](a.md)'
    const plan = planLinks(t, [entry('x', 'a.md'), entry('x', 'b.md')], 'n.md')
    expect(plan.slotOf({ kind: 'rel', target: 'a.md', text: 'x' })).toBe(0)
    expect(plan.slotOf({ kind: 'wiki', target: 'b', text: 'x' })).toBe(1)
  })
  test('a list cut short by the size cap: the front is matched, the rest is plain', () => {
    const t = '[[a]] [[b]] [[c]]'
    const plan = planLinks(t, [entry('a', 'a.md'), entry('b', 'b.md')], 'n.md')
    expect(plan.slotOf({ kind: 'wiki', target: 'c', text: 'c' })).toBe(-1)
    expect(plan.slotOf({ kind: 'wiki', target: 'b', text: 'b' })).toBe(1)
  })
  test('an older bridge (wiki before relative, links in code): never a wrong entry', () => {
    const t = '[x](a.md) `code` [[b|x]]'
    const old = [entry('x', 'b.md'), entry('x', 'a.md')] // wiki first
    const plan = planLinks(t, old, 'n.md')
    expect(plan.slotOf({ kind: 'rel', target: 'a.md', text: 'x' })).toBe(1)
    expect(plan.slotOf({ kind: 'wiki', target: 'b', text: 'x' })).toBe(0)
    // an extra entry for a link in code, same label as a real one: cannot tell, so nothing is guessed
    const two = planLinks('`[[a|x]]` [[b|x]]', [entry('x', 'a.md'), entry('x', 'b.md')], 'n.md')
    expect(two.slotOf({ kind: 'wiki', target: 'b', text: 'x' })).toBe(1) // the file name settles it
    const same = planLinks('`[[a|x]]` [[a2|x]]', [entry('x', null), entry('x', null)], 'n.md')
    expect(same.slotOf({ kind: 'wiki', target: 'a2', text: 'x' })).toBe(-1)
  })
})
