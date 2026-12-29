// WP-V0 acceptance, protocol part: the v2 frames, ids, config fields, the pure driving
// helpers, the share body rule and the FTS5 query builder against a REAL FTS5 (node:sqlite).
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { buildFtsQuery, isSafeRelPath, MemoryPath, stripExternalBlocks, wrapExternal } from '../src/index.ts'

describe('ids', () => {
  it('MemoryPath / isSafeRelPath reject everything outside a root', () => {
    for (const ok of ['notes.md', 'projects/example/overview.md', 'café/naïve.md', 'a b/c-d_e.txt'])
      expect(MemoryPath.safeParse(ok).success, ok).toBe(true)
    for (const bad of [
      '',
      '/abs',
      '../x',
      'a/../b',
      'a/./b',
      '.',
      'a//b',
      'a/',
      'a\\b',
      'a\u0000b',
      'a\nb',
      'a\u007fb',
      'é'.repeat(257), // 514 UTF-8 bytes, 257 characters
    ])
      expect(isSafeRelPath(bad), JSON.stringify(bad.slice(0, 12))).toBe(false)
    expect(isSafeRelPath('x'.repeat(512))).toBe(true)
    expect(isSafeRelPath('x'.repeat(513))).toBe(false)
  })
})

describe('driving.ts', () => {
  it('stripExternalBlocks removes the warning and the block, and stray markers', () => {
    const w = wrapExternal('body', { source: 'X' })
    expect(stripExternalBlocks(`a\n${w}\nb`)).toBe('a\n\nb')
    expect(stripExternalBlocks('<<<END_EXTERNAL_UNTRUSTED_CONTENT id="x">>> hi')).toBe(' hi')
  })
})

describe('fts-query.ts against a real FTS5', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(
    "CREATE VIRTUAL TABLE t USING fts5(text, transcript, names, files, card, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')",
  )
  const ins = db.prepare('INSERT INTO t(text, transcript, names, files, card) VALUES (?, ?, ?, ?, ?)')
  ins.run('draft the release notes for v0.3', '', '', '', '')
  ins.run('remind me about the café party', 'release party', 'notes.md', '', '')
  ins.run('NEAR the "quoted" thing - minus', '', '', '', '')
  const match = (q: string) => {
    const f = buildFtsQuery(q)
    if (f.match === null) return []
    return db.prepare('SELECT rowid FROM t WHERE t MATCH ? ORDER BY rowid').all(f.match) as Array<{ rowid: number }>
  }

  it('finds words, prefixes, phrases and folded accents; NOT never stands alone', () => {
    expect(match('release').map((r) => r.rowid)).toEqual([1, 2])
    expect(match('rel').map((r) => r.rowid)).toEqual([1, 2]) // the last bare term is a prefix
    expect(match('"release notes"').map((r) => r.rowid)).toEqual([1])
    expect(match('cafe').map((r) => r.rowid)).toEqual([2])
    expect(match('release -party').map((r) => r.rowid)).toEqual([1])
    expect(buildFtsQuery('-party').match).toBeNull()
    expect(buildFtsQuery('   ').match).toBeNull()
  })
  it('operators and syntax typed by the owner are literal or dropped, never an FTS5 error', () => {
    for (const q of ['NEAR(the thing)', '"', '""', '-', 'a OR b', 'text:release', 'x*', '^start', 'a AND', '(', 'NOT'])
      expect(() => match(q), q).not.toThrow()
    expect(match('NEAR').map((r) => r.rowid)).toEqual([3])
  })
})
