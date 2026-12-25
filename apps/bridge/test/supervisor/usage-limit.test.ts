// gate-reads: apps/desktop/Tests/Fixtures/*
// Claude Code's usage-limit screen on Linux (supervisor/usage-limit.ts, the Mac's UsageLimitScreenTests ported): read loosely on
// the words and strictly on the shape, never a key, the owner's line, one line an hour, and the reset as a moment. The screens are
// SYNTHETIC (apps/desktop/Tests/Fixtures/synthetic/usage-limit*.txt, README): no real capture exists yet.
import { describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { type KeyIntent, keysAllowed } from '../../src/supervisor/key-guard.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { isUsageLimit, readUsageLimit } from '../../src/supervisor/usage-limit.ts'

/** Every intent a sender may state. */
const INTENTS: Array<[string, KeyIntent]> = [
  ['box-empty', { type: 'box', holds: 'empty' }],
  ['box-ours', { type: 'box', holds: 'ours' }],
  ...(['theme', 'security_notes', 'trust', 'mcp_consent', 'dev_channels', 'bypass'] as const).map(
    (k) => [k, { type: 'dialog', kind: k }] as [string, KeyIntent],
  ),
]
/** The table both key guards are checked against (the Mac's KeyGuardTests reads it too). */
const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/key-guard-vectors.json'), 'utf8'),
) as {
  captures: Record<string, string[]>
  usage_limit: Record<string, { model: string | null; resets: string | null }>
  not_usage_limit: string[]
  status_row_vectors: { vectors: Array<{ name: string; rows: string[]; box_empty: boolean; above?: string[] }> }
  status_row_probes: { probes: Array<{ name: string; rows: string[]; note: string; box_empty: boolean }> }
}
const rows = (name: string) =>
  parseCapture(readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic', `${name}.txt`), 'utf8'))

describe('the usage-limit screen', () => {
  const ALL = Object.keys(VECTORS.usage_limit)
  for (const name of ALL)
    it(`${name}: read, and no key may go to it`, () => {
      expect(readUsageLimit(rows(name))).not.toBeNull()
      expect(isUsageLimit(rows(name))).toBe(true)
      for (const i of INTENTS) expect(keysAllowed(rows(name), i[1]), i[0]).toBe(false)
    })
})

describe('the key guard: an allowlist, by what the sender means to press (key-guard.ts, Fable R3)', () => {
  const FIX = join(import.meta.dir, '../../../desktop/Tests/Fixtures')
  /** A capture's rows, coloured when its .ansi.txt exists (the live guard always has colours). */
  const capture = (rel: string) => {
    const ansi = join(FIX, rel.replace(/\.txt$/, '.ansi.txt'))
    return parseCapture(readFileSync(existsSync(ansi) ? ansi : join(FIX, rel), 'utf8'))
  }
  const allowed = (r: string[]) =>
    INTENTS.filter(([, i]) => keysAllowed(r, i))
      .map(([n]) => n)
      .join(',') || '-'
  // EVERY real capture, and what each intent may do on it (reviewed by hand, 2026-11-13), from the table the Mac's key guard is checked
  // against too (Fixtures/key-guard-vectors.json): the intents this side has, in INTENTS order. The dialog captures allow only their
  // own kind; the input box allows typing only when it is empty (a plain capture's placeholder reads as a draft: the live guard
  // reads colours) and the Enter only when it holds Talos's line; every permission prompt and unknown select allows nothing.
  const TABLE: Record<string, string> = Object.fromEntries(
    Object.entries(VECTORS.captures).map(([rel, names]) => [
      rel,
      INTENTS.map(([n]) => n)
        .filter((n) => names.includes(n))
        .join(',') || '-',
    ]),
  )
  it('every real capture: each intent allowed exactly as reviewed; none of them missing from the table', () => {
    const seen: string[] = []
    const walk = (d: string) => {
      for (const n of readdirSync(join(FIX, d))) {
        const rel = `${d}/${n}`
        if (statSync(join(FIX, rel)).isDirectory()) walk(rel)
        else if (n.endsWith('.txt') && !n.endsWith('.ansi.txt')) seen.push(rel)
      }
    }
    for (const d of readdirSync(FIX)) if (d.startsWith('real')) walk(d)
    expect(seen.sort()).toEqual(Object.keys(TABLE).sort())
    for (const rel of seen) expect(allowed(capture(rel)), rel).toBe(TABLE[rel] as string)
  })
  it('a menu quoted in the conversation, the empty box live under it: typed into (Fable R2-1); the menu live: never', () => {
    expect(keysAllowed(rows('usage-limit-quoted'), { type: 'box', holds: 'empty' })).toBe(true)
    expect(isUsageLimit(rows('usage-limit-quoted'))).toBe(false)
  })
})
