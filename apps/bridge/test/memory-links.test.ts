// Memory links on the Mac side: what counts as a link, how `[[../x]]` resolves, and how many a note may list.
import { describe, expect, test } from 'bun:test'
import { scanLinks } from '@talos-app/protocol'
import { type FileIndex, resolveLinks } from '../src/memory/text.ts'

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
) => resolveLinks(scanLinks(text), { rootId: 'wiki', path: from }, index, visible).map((l) => l.path)

describe('relative wiki links', () => {
  test('[[../people/foo]] and [[./deep/leaf]] resolve against the note folder', () => {
    expect(resolve('[[../people/foo]] [[./deep/leaf]] [[../top]]')).toEqual([
      'people/foo.md',
      'concepts/deep/leaf.md',
      'top.md',
    ])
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
    resolveLinks(scanLinks(text), { rootId: 'wiki', path: from }, liar, () => true).map((l) => l.path)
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
