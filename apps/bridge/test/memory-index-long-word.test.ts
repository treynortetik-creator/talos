// A note with one very long word (a hex dump, a key, an encoded file) must not hold the bridge: the name index is built on its
// only thread. The single pass that finds the prose must drop exactly what the pattern it replaced dropped, in the bridge and the kit.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { loadMemoryConfig } from '../src/memory/config.ts'
import * as indexBuild from '../src/memory/index-build.ts'
import { MemoryScope } from '../src/memory/scope.ts'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'long-word-')))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

/** Builds the index of one note with this body; returns the time it took. */
function build(name: string, body: string): number {
  const agent = join(tmp, name, 'agent')
  const home = join(tmp, name, 'home')
  mkdirSync(join(agent, 'notes', 'people'), { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(agent, 'notes', 'people', 'ada-quill.md'), `---\ntitle: Ada Quill\ntype: person\n---\n\n${body}\n`)
  const roots = [{ id: 'n', label: 'n', path: 'notes' }]
  writeFileSync(
    join(home, 'memory.json'),
    JSON.stringify({ version: 1, enabled: true, agent_dir: agent, roots, max_file_kb: 512 }),
    { mode: 0o600 },
  )
  const cfg = loadMemoryConfig(home)
  if (!cfg.ok) throw new Error('memory.json was refused')
  const start = performance.now()
  const g = indexBuild.buildIndex(new MemoryScope(cfg.config), {
    now: 1_700_000_000_000,
    rootsSig: 'x',
    configDir: join(tmp, name),
    dictionary: '/nonexistent',
    propernames: '/nonexistent',
  })
  const took = performance.now() - start
  expect(g.notes.map((n) => n.t)).toEqual(['Ada Quill'])
  return took
}

describe('a very long word does not hold the build', () => {
  test.each([
    ['one word', '0123456789abcdef'.repeat(6_250)],
    ['one word that ends in a dot', `${'0123456789abcdef'.repeat(6_250)}.`],
    ['one word full of code spans', '`a`b'.repeat(25_000)],
    ['one word full of opening brackets', '['.repeat(100_000)],
    ['links that never close', '[[a '.repeat(25_000)],
  ])(
    '100 KB: %s',
    (name, body) => {
      expect(build(name.replaceAll(' ', '-'), body)).toBeLessThan(t(1_500))
    },
    120_000,
  )
})

const BY_HAND = [
  '',
  ' ',
  'Ada',
  'see https://example.com/a?b=c now',
  'see https:// now',
  '(notes/ada.md) and C:\\temp\\x, then end.',
  'Ada. Quill... e.g. / . \\ ./ a/ /a',
  'the `code span` ends',
  'mid`code span`word',
  'x`a b`c.d e',
  'x`a b`c d.e',
  '`foo/bar baz` qux`',
  '`a`b`c`d` e',
  'pre[[Ada Quill]]post',
  'pre[[Ada Quill]]post.md x',
  '[[a]b]] [[c]] [[[d]]] [[e]]]',
  '[[never closed `x` y',
  '[[a\nb]] `c\n\nd` e',
  '[[a `b]] c` d',
  '`a [[b` c]] d',
  '[[people/ada|Ada]] x',
  'caf\u00e9 \u{1f600}`a`\u{1f600} \u00a0x\u2003y.z',
]

let cases: string[] = []
beforeAll(() => {
  // a fixed sequence (a linear congruential generator), so a failure comes back on the next run
  let seed = 20_317
  const rnd = (n: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
    return (seed >>> 8) % n
  }
  const pieces = [
    'a',
    'Ada',
    "o'b",
    ' ',
    ' ',
    '\n',
    '`',
    '`',
    '[',
    '[[',
    ']',
    ']]',
    '/',
    '\\',
    '.',
    'https://',
    '\u00e9',
  ]
  cases = [...BY_HAND]
  for (let n = 0; n < 60_000; n++) {
    let s = ''
    for (let k = rnd(24); k >= 0; k--) s += pieces[rnd(pieces.length)]
    cases.push(s)
  }
})
