// The bridge builds the name index itself from the memory roots set in Talos (issue 2057): no kit hook, no kit folder layout.
import { describe, expect, test } from 'bun:test'
import { judgeNote } from '../src/memory/note-privacy.ts'
import { lookupNotes, refreshIndex } from '../src/memory/reflex.ts'
import { memoryIndexFixture } from './memory-index-fixture.ts'

const setup = memoryIndexFixture()

const note = (title: string, extra = '', body = 'Some text about them.') =>
  `---\ntitle: ${title}\ntype: person\ndescription: ${title} works on the launch\n${extra}---\n\n# ${title}\n\n${body}\n`

const paths = (ctx: never, text: string, thread = 'main') => lookupNotes(ctx, text, thread).map((n) => n.path)

describe('the bridge builds the index itself', () => {
  test('a root outside the memory scope is never indexed: a note under a folder marked private stays out', () => {
    const s = setup(
      {
        'wiki/people/ada-quill.md': note('Ada Quill'),
        'wiki/secret/sam-ortega.md': note('Sam Ortega'),
        'wiki/secret/.talos-private': '',
      },
      [{ id: 'w', path: 'wiki' }],
    )
    refreshIndex(s.ctx)
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual([])
    expect(paths(s.ctx, 'Ask Ada Quill')).toEqual(['people/ada-quill.md'])
  })
})

describe('what the index hides (the kit rule, failing closed)', () => {
  test('ambiguous or disguised private marks keep a note out of search', () => {
    for (const header of [
      'confidential: maybe',
      'confidential: false\nconfidential: true',
      'tags: [confidential: true]',
      'privacy: EXTRA-SENSITIVE',
      'about: >\n  confidential: yes',
      'confi\u200bdential: true',
      'note: "a\n---\nsecond"\n"private": true',
      'status: superseded by [[x]]',
    ])
      expect(judgeNote(Buffer.from(note('X Y', `${header}\n`))).hidden).toBe(true)
    expect(judgeNote(Buffer.from('---\ntitle: X Y\nno closing fence\n')).hidden).toBe(true)
    expect(judgeNote(Buffer.from(note('X Y', 'confidential: false\n'))).hidden).toBe(false)
  })

  test('a UTF-16 note is read as the kit reads it: shown when ordinary, hidden when it carries a mark', () => {
    expect(judgeNote(Buffer.from(`\uFEFF${note('X Y')}`, 'utf16le')).hidden).toBe(false)
    expect(judgeNote(Buffer.from(`\uFEFF${note('X Y', 'confidential: true\n')}`, 'utf16le')).hidden).toBe(true)
  })
})
