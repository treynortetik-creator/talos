// How the bridge runner deals the rest files into piles (scripts/test-parallel.ts): by measured seconds when the table has
// them, a file the table lacks by its size at the table's pace, and a macOS-only file only to a pile that has the tool `macos`.
import { afterAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, '../scripts/test-parallel.ts')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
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
