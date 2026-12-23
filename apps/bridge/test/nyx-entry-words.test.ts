// The quoting of a Nyx helper line and the reading of it back, against the table the Mac's ShellLine is checked against too
// (apps/desktop/Tests/Fixtures/nyx-entry-words.json), so the two sides write and read the same bytes.
// gate-reads: apps/desktop/Tests/Fixtures/nyx-entry-words.json
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { quoteWord, shellReadChar, splitLine } from '../src/guards/command-line.ts'

type Entry = { what: string; home: string; agent: string; launcher?: string; cwd?: string; ok: boolean }
const table = JSON.parse(
  readFileSync(join(import.meta.dir, '../../desktop/Tests/Fixtures/nyx-entry-words.json'), 'utf8'),
) as {
  quote: { word: string; out: string | null }[]
  split: { line: string; words: string[] | null }[]
  entries: Entry[]
}

describe('the shared word table', () => {
  test.each(table.quote)('quote $word', ({ word, out }) => {
    expect(quoteWord(word) ?? null).toBe(out)
    expect(shellReadChar(word) === undefined).toBe(out !== null)
  })
  test.each(table.split)('split $line', ({ line, words }) => {
    expect(splitLine(line)).toEqual(words)
  })
})
