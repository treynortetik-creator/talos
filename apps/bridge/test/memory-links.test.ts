// Memory links on the Mac side: what counts as a link, how `[[../x]]` resolves, and how many a note may list.
import { describe, expect, test } from 'bun:test'
import { extractLinks, type FileIndex, resolveLinks } from '../src/memory/text.ts'

const FILES = [
  'people/foo.md',
  'people/bar baz.md',
  'concepts/index.md',
  'concepts/deep/leaf.md',
  'top.md',
  'private/secret.md',
]
const index: FileIndex = {
  has: (_r, p) => FILES.includes(p),
  paths: () => FILES,
  rootIds: () => ['wiki'],
}
const resolve = (
  text: string,
  from = 'concepts/index.md',
  visible = (_r: string, p: string) => !p.startsWith('private/'),
) => resolveLinks(extractLinks(text), { rootId: 'wiki', path: from }, index, visible).map((l) => l.path)

describe('relative wiki links', () => {
  test('[[../people/foo]] and [[./deep/leaf]] resolve against the note folder', () => {
    expect(resolve('[[../people/foo]] [[./deep/leaf]] [[../top]]')).toEqual([
      'people/foo.md',
      'concepts/deep/leaf.md',
      'top.md',
    ])
  })
  test('a link that climbs out of the root is grey, however it is spelled', () => {
    expect(resolve('[[../../people/foo]] [[../../../top]] [[../../..]] [[a/../../top]] [[..\\..\\top]]')).toEqual([
      null,
      null,
      null,
      null,
      null,
    ])
    // from the top folder, one ../ is already out
    expect(resolve('[[../top]]', 'top.md')).toEqual([null])
    expect(resolve('[[../../../../etc/passwd]]', 'a.md')).toEqual([null])
  })
  test('a relative link to a hidden note is still path:null', () => {
    expect(resolve('[[../private/secret]]')).toEqual([null])
  })
})

describe('the root is a wall, whatever the file index says', () => {
  // an index that claims every path exists: only the guard in resolveLinks stands between a link and the outside
  const liar: FileIndex = {
    has: () => true,
    paths: () => ['../outside.md', '../../x/outside.md', '/abs/outside.md', 'a/../../outside.md', 'inside.md'],
    rootIds: () => ['wiki'],
  }
  const out = (text: string, from = 'concepts/index.md') =>
    resolveLinks(extractLinks(text), { rootId: 'wiki', path: from }, liar, () => true).map((l) => l.path)
  test('relative links and ../ wiki links that leave the root are null even if the index says yes', () => {
    expect(out('[a](../../outside.md) [b](../../../x/outside.md) [c](a/../../../outside.md)')).toEqual([
      null,
      null,
      null,
    ])
    expect(out('[[../../outside]] [[../../../x/outside]] [[a/../../outside]]')).toEqual([null, null, null])
    expect(out('[[../outside]]', 'top.md')).toEqual([null])
  })
})

describe('what is a link', () => {
  test('links inside inline code and fences are not links; code next to a link does not hide it', () => {
    const t =
      'Use `[[people/foo]]` or ``[[x]] with ` inside`` here.\n```\n[[fenced]]\n```\n[[top]] and `a` [[people/foo]] `b`'
    expect(extractLinks(t).map((x) => x.target)).toEqual(['top', 'people/foo'])
    expect(extractLinks('`[a](b.md)` [c](d.md)').map((x) => x.target)).toEqual(['d.md'])
  })
})
