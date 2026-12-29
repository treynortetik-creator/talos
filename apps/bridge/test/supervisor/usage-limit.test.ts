// gate-reads: apps/desktop/Tests/Fixtures/*
import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type KeyIntent, keysAllowed } from '../../src/supervisor/key-guard.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { isUsageLimit } from '../../src/supervisor/usage-limit.ts'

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
}
const rows = (name: string) =>
  parseCapture(readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/synthetic', `${name}.txt`), 'utf8'))

describe('the key guard: an allowlist, by what the sender means to press (key-guard.ts, Fable R3)', () => {
  const FIX = join(import.meta.dir, '../../../desktop/Tests/Fixtures')
  /** A capture's rows, coloured when its .ansi.txt exists (the live guard always has colours). */
  const capture = (rel: string) => {
    const ansi = join(FIX, rel.replace(/\.txt$/, '.ansi.txt'))
    return parseCapture(readFileSync(existsSync(ansi) ? ansi : join(FIX, rel), 'utf8'))
  }
  it('only the intended keys are allowed on each captured screen', () => {
    for (const [path, allowed] of Object.entries(VECTORS.captures)) {
      const screen = capture(path)
      for (const [name, intent] of INTENTS) expect(keysAllowed(screen, intent), path).toBe(allowed.includes(name))
    }
  })
  it('a live limit menu blocks typing but a quoted menu does not', () => {
    const menu = rows('usage-limit')
    expect(isUsageLimit(menu)).toBe(true)
    for (const [, intent] of INTENTS) expect(keysAllowed(menu, intent)).toBe(false)
    expect(keysAllowed(rows('usage-limit-quoted'), { type: 'box', holds: 'empty' })).toBe(true)
    expect(isUsageLimit(rows('usage-limit-quoted'))).toBe(false)
  })
})
