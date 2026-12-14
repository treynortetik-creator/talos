// How the bridge runner deals the rest files into piles (scripts/test-parallel.ts): by measured seconds when the table has
// them, a file the table lacks by its size at the table's pace, and a macOS-only file only to a pile that has the tool `macos`.
import { afterAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KNOWN_TOOLS, shard, weigh } from '../scripts/test-parallel.ts'

const script = join(import.meta.dir, '../scripts/test-parallel.ts')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

test('weigh: a file in the table weighs its seconds, one the table lacks its size at the table pace', () => {
  const files = [
    { name: 'a.test.ts', size: 1000 },
    { name: 'b.test.ts', size: 3000 },
    { name: 'new.test.ts', size: 2000 },
  ]
  const w = weigh(files, 'a.test.ts\t10\nb.test.ts\t30\nstale.test.ts\t99\n')
  expect(w.map((f) => [f.name, f.weight])).toEqual([
    ['a.test.ts', 10],
    ['b.test.ts', 30],
    ['new.test.ts', 20], // 2000 bytes at 40 s over 4000 bytes
  ])
})

test('weigh: no file in the table: the weight is the size', () => {
  const w = weigh([{ name: 'a.test.ts', size: 1234 }], 'other.test.ts\t5\n')
  expect(w[0]?.weight).toBe(1234)
  expect(weigh([{ name: 'a.test.ts', size: 7 }], '')[0]?.weight).toBe(7)
})

test('shard deals by seconds, not by size: a small slow file balances the big fast ones', () => {
  // by size the two 900-byte files would open the piles; by seconds the slow one stands alone and the rest pile up beside it
  const files = weigh(
    [
      { name: 'big1.test.ts', size: 900 },
      { name: 'big2.test.ts', size: 900 },
      { name: 'slow.test.ts', size: 10 },
      { name: 'mid.test.ts', size: 10 },
    ],
    'big1.test.ts\t5\nbig2.test.ts\t5\nslow.test.ts\t100\nmid.test.ts\t60\n',
  )
  expect(shard(files, 1, 2)).toEqual(['slow.test.ts'])
  expect(shard(files, 2, 2)).toEqual(['mid.test.ts', 'big1.test.ts', 'big2.test.ts'])
  // the same files dealt by size alone give other piles
  const bySize = files.map(({ weight: _w, ...f }) => f)
  expect(shard(bySize, 1, 2)).not.toEqual(shard(files, 1, 2))
})

test('shard: the same input gives the same piles twice, disjoint and complete', () => {
  const files = weigh(
    Array.from({ length: 40 }, (_, i) => ({ name: `f${i}.test.ts`, size: 100 + ((i * 37) % 11) })),
    Array.from({ length: 30 }, (_, i) => `f${i}.test.ts\t${(i * 7) % 13}.5`).join('\n'),
  )
  const a = [shard(files, 1, 2), shard(files, 2, 2)]
  const b = [shard([...files].reverse(), 1, 2), shard([...files].reverse(), 2, 2)]
  expect(b).toEqual(a)
  expect([...a[0]!, ...a[1]!].sort()).toEqual(files.map((f) => f.name).sort())
})

test('shard: a file needing macos is never dealt to a pile without it', () => {
  const files = Array.from({ length: 12 }, (_, i) => ({
    name: `f${i}.test.ts`,
    size: 100 + i,
    weight: 100 - i,
    needs: i % 2 === 0 ? ['macos'] : [],
  }))
  const pile1 = shard(files, 1, 2, [[], ['tmux', 'macos']])
  for (const n of pile1) expect(files.find((f) => f.name === n)?.needs).toEqual([])
  expect(shard(files, 2, 2, [[], ['tmux', 'macos']])).toEqual(expect.arrayContaining(['f0.test.ts', 'f2.test.ts']))
})

test('macos is a known tool', () => {
  expect(KNOWN_TOOLS).toContain('macos')
})

test('--macos-only: the listed file needs macos, so only the pile with macos reports it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-shard-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'test'))
  for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(dir, 'test', `${n}.test.ts`), `// ${n}\n`.repeat(3))
  const list = join(dir, 'macos.txt')
  writeFileSync(list, 'test/a.test.ts\ntest/c.test.ts\n')
  const run = (k: number, withList: boolean) =>
    spawnSync(
      'bun',
      [
        'run',
        script,
        '--shard',
        `${k}/2`,
        '--pile-tools',
        '|macos',
        ...(withList ? ['--macos-only', list] : []),
        '--needs',
        dir,
      ],
      { encoding: 'utf8' },
    )
  expect(run(1, true).stdout.trim()).toBe('') // pile 1 has no macos: nothing it needs
  expect(run(2, true).stdout.trim()).toBe('macos')
  // without the list the files need nothing: the piles are what they were
  expect(run(2, false).stdout.trim()).toBe('')
  // a list that is not there is a usage error, not "no macOS files"
  const bad = spawnSync(
    'bun',
    ['run', script, '--shard', '1/2', '--macos-only', join(dir, 'none.txt'), '--needs', dir],
    {
      encoding: 'utf8',
    },
  )
  expect(bad.status).toBe(64)
})
