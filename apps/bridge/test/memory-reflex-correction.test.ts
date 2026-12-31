import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { lookupNotes, refreshIndex } from '../src/memory/reflex.ts'
import { memoryIndexFixture } from './memory-index-fixture.ts'

const setup = memoryIndexFixture()

test('either gap log switch prevents saving a corrected note path', () => {
  const path = 'wiki/projects/reading-list.md'
  const note = '---\ntitle: Reading List\ntype: project\ndescription: Books to read\n---\n\n# Reading List\n'
  const { ctx, file } = setup({ [path]: note }, [{ id: 'wiki', path: 'wiki' }])
  const review = join(dirname(file), 'reflex-sessions/thread-main.json.review')
  const flags = ['TALOS_NO_GAPLOG', 'TALOS_GAP_LOG_OFF']
  const saved = flags.map((key) => process.env[key])
  try {
    for (const key of flags) delete process.env[key]
    refreshIndex(ctx)
    expect(lookupNotes(ctx, 'Open the Reading List')).toHaveLength(1)
    for (const key of flags) {
      process.env[key] = '1'
      lookupNotes(ctx, 'Correction: Reading List')
      expect(existsSync(review)).toBe(false)
      delete process.env[key]
    }
    lookupNotes(ctx, 'Correction: Reading List')
    expect(JSON.parse(readFileSync(review, 'utf8')).paths).toEqual([path])
  } finally {
    for (const [i, key] of flags.entries())
      if (saved[i] === undefined) delete process.env[key]
      else process.env[key] = saved[i]
  }
})
