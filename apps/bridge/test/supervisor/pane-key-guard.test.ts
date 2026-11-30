// The key a card of a tool permission, a question or the usage-limit menu may press (key-guard.ts `pane`): only on the exact
// screen the card was made for, only the number of a button the card has, Escape only on the usage-limit menu. Walked over
// both shared tables (key-guard-vectors.json's captures and pane-select-vectors.json's screens).
import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { keyRefusal, keysAllowed, type PaneKey } from '../../src/supervisor/key-guard.ts'
import { offeredOptions, readPaneSelect, rowForOption } from '../../src/supervisor/pane-select.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'

const FIX = join(import.meta.dir, '../../../desktop/Tests/Fixtures')
const json = (n: string) => JSON.parse(readFileSync(join(FIX, n), 'utf8'))
const PANES = json('pane-select-vectors.json').screens as Record<string, { kind: PaneKey['kind']; bound: string }>
const GUARD = json('key-guard-vectors.json') as { captures: Record<string, string[]>; not_usage_limit: string[] }

type Intent = {
  name: string
  capture?: string
  hostile?: string
  kind: PaneKey['kind']
  bound: string
  number?: number
  allow: boolean
}
const INTENT_ROWS = json('key-guard-vectors.json').pane_intents as Intent[]
const HOSTILE = json('pane-select-vectors.json').hostile as Record<string, string[]>

/** A screen's rows as the live guard gets them: with colours where a coloured capture exists. */
const screen = (rel: string) => {
  const ansi = join(FIX, rel.replace(/\.txt$/, '.ansi.txt'))
  return parseCapture(readFileSync(existsSync(ansi) ? ansi : join(FIX, rel), 'utf8'))
}
const key = (kind: PaneKey['kind'], bound: string, number?: number): PaneKey =>
  kind === 'usage_limit' ? { type: 'pane', kind, bound } : { type: 'pane', kind, bound, number: number ?? 1 }

/** Every key that is some listed screen's own button, each once. */
const ALL_KEYS = Object.keys(PANES).flatMap((rel) => {
  const s = readPaneSelect(screen(rel))
  if (!s) return []
  if (s.kind === 'usage_limit') return [key(s.kind, s.bound)]
  return offeredOptions(s).map((_, i) => key(s.kind, s.bound, s.rows[rowForOption(s, i) as number]?.number))
})

const OWN_KEYS = [...new Map(ALL_KEYS.map((k) => [JSON.stringify(k), k])).values()]

/** On these a digit would be typed into the question's text field, not choose a row. */
const TYPING = [
  'synthetic/askuser-cursor-on-text.txt',
  'synthetic/askuser-typed.txt',
  'real-2.1.329/askuser-field-focused.txt',
]

describe('the key of a pane card (key-guard.ts)', () => {
  it('the shared pane-intent rows (the Mac’s KeyGuardTests walks them too)', () => {
    expect(INTENT_ROWS.filter((r) => r.allow).length).toBeGreaterThanOrEqual(4)
    for (const r of INTENT_ROWS) {
      const rows = r.hostile === undefined ? screen(r.capture as string) : (HOSTILE[r.hostile] as string[])
      expect(keysAllowed(rows, key(r.kind, r.bound, r.number)), r.name).toBe(r.allow)
    }
  })
  it('each listed screen takes its own buttons’ keys, except where the cursor is in the question’s text field', () => {
    for (const [rel, v] of Object.entries(PANES)) {
      const s = readPaneSelect(screen(rel))
      if (!s) throw new Error(`${rel} not read`)
      const numbers =
        s.kind === 'usage_limit' ? [1] : offeredOptions(s).map((_, i) => s.rows[rowForOption(s, i) as number]?.number)
      for (const n of numbers)
        expect(keysAllowed(screen(rel), key(v.kind, v.bound, n)), `${rel} ${n}`).toBe(!TYPING.includes(rel))
    }
  })
  it(
    'a screen takes no key made for another screen, on every capture in both tables',
    () => {
      const all = [...new Set([...Object.keys(GUARD.captures), ...Object.keys(PANES)])]
      for (const rel of all) {
        const here = PANES[rel]?.bound
        for (const k of OWN_KEYS)
          if (k.bound !== here) expect(keysAllowed(screen(rel), k), `${rel} ${k.kind}`).toBe(false)
      }
      for (const name of GUARD.not_usage_limit)
        for (const k of OWN_KEYS.filter((k) => k.kind === 'usage_limit'))
          expect(keysAllowed(screen(`synthetic/${name}.txt`), k), name).toBe(false)
    },
    t(30_000),
  )
  it('a row that grants more than this once, the free-text row and Chat about this have no key', () => {
    const tool = screen('real-2.1.318/bash-permission.txt')
    const t = readPaneSelect(tool)?.bound as string
    expect([1, 2, 3, 4, 5].filter((n) => keysAllowed(tool, key('tool_permission', t, n)))).toEqual([1, 4])
    const ask = screen('real-2.1.318/askuser-select.txt')
    const a = readPaneSelect(ask)?.bound as string
    expect([1, 2, 3, 4].filter((n) => keysAllowed(ask, key('agent_question', a, n)))).toEqual([1, 2])
  })
  it('the usage-limit menu takes only its own card’s Escape: never a digit, never another menu’s', () => {
    const menu = screen('synthetic/usage-limit.txt')
    const bound = readPaneSelect(menu)?.bound as string
    expect(keysAllowed(menu, key('usage_limit', bound))).toBe(true)
    expect(keyRefusal(menu, { type: 'pane', kind: 'tool_permission', bound, number: 1 })?.why).toBe('usage_limit')
    expect(keyRefusal(menu, { type: 'dialog', kind: 'trust' })?.why).toBe('usage_limit')
    const other = screen('synthetic/usage-limit-session.txt')
    expect(keyRefusal(other, key('usage_limit', bound))?.why).toBe('usage_limit')
    // an Escape for a menu that has left the pane
    expect(keyRefusal(screen('synthetic/usage-limit-after-esc.txt'), key('usage_limit', bound))?.why).toBe(
      'not_usage_limit',
    )
  })
})
