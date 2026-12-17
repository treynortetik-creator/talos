// The quoting of a Nyx helper line and the reading of it back, against the table the Mac's ShellLine is checked against too
// (apps/desktop/Tests/Fixtures/nyx-entry-words.json), so the two sides write and read the same bytes.
// gate-reads: apps/desktop/Tests/Fixtures/nyx-entry-words.json
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quoteWord, shellReadChar, splitLine } from '../src/guards/command-line.ts'
import { nyxEntry, nyxEntryProblem } from '../src/nyx-agents/entry.ts'
import { setApproved } from '../src/nyx-agents/files.ts'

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
  test('what quoteWord writes splits back to the word', () => {
    for (const { word, out } of table.quote) if (out !== null) expect(splitLine(out)).toEqual([word])
  })
  test('the table holds the whitespace the two sides used to disagree on', () => {
    const words = table.quote.filter((c) => c.out === null).map((c) => c.word)
    for (const ch of ['\u0085', '﻿', ' ', '\t']) expect(words.some((w) => w.includes(ch))).toBe(true)
  })
})

describe('the problem line and the entry agree on every word the entry quotes', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
  })
  const trusted = { bun: '/opt/Talos Apps/bin/bun', bridgeDir: '/opt/Talos Apps/apps/bridge' }

  test.each(table.entries)('$what', (c) => {
    const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'nyxw-')))
    roots.push(root)
    const talosHome = root + c.home
    mkdirSync(talosHome, { recursive: true })
    writeFileSync(join(talosHome, 'config.json'), JSON.stringify({ memory: { nyx_url: 'https://nyx.example.com/' } }))
    setApproved(talosHome, c.agent, 1)
    const lock = c.launcher !== undefined && c.cwd !== undefined ? { launcher: c.launcher, cwd: c.cwd } : undefined
    const entry = nyxEntry({ talosHome, agent: c.agent, ...(lock ? { lock } : {}), trusted, writable: [] })
    const problem = nyxEntryProblem(trusted, [], { talosHome, agent: c.agent, ...(lock ? { lock } : {}) })
    expect(entry !== undefined).toBe(c.ok)
    expect(problem === null).toBe(c.ok)
    if (!c.ok) expect(problem).toContain('has a character a shell reads')
    if (entry) expect(splitLine(entry.headersHelper as string)?.includes(talosHome)).toBe(true)
  })
})
