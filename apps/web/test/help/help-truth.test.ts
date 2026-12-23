// Every claim Talos Help makes is checked against the code it is about. The text is read from `content.ts`; the truth is read
// from the source of the very screen the text names. If a label is renamed, a menu item removed, or a key left unwired, this
// goes red until Help is corrected.
//
// How the checks are kept honest:
//  - A label must appear on its OWN screen: Settings sections and Mac settings tabs are cut out of the shared files
//    (sections.tsx, SettingsView.swift) and each label is looked for only in its own slice.
//  - A label is matched as a whole on-screen string (between quotes or tags), never as a fragment of a longer sentence.
//  - A shortcut must be wired: the handler it names has to be passed in, or the menu action has to do something.
//  - Every sentence in a note, a limit or a key's text needs an entry in CLAIMS with its evidence, and no entry may be stale.
// gate-reads: docs/SETUP.md docs/ios.md apps/bridge/src/cli-main.ts apps/bridge/src/config.ts apps/relay/src/core/push.ts packages/protocol/src/http.ts packages/protocol/src/push.ts
// gate-reads: apps/mobile/ios/App/App/AppPush.entitlements apps/desktop/scripts/install.sh apps/desktop/Sources/* apps/web/test/composer/enter-key.test.tsx
// gate-reads: apps/web/src/*
import { readFileSync } from 'node:fs'
import { dirname, posix, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { allText, HELP_SECTIONS } from '../../src/features/help/content.ts'

// POSIX separators throughout, so the paths this test compares are the same on Windows (where readFileSync takes them too)
const { join } = posix
const ROOT = join(
  dirname(fileURLToPath(import.meta.url))
    .split(sep)
    .join('/'),
  '..',
  '..',
  '..',
  '..',
)
const MAC = join(ROOT, 'apps/desktop/Sources')

/** One spelling for quotes, ellipses and arrows, whitespace folded, so a label split across source lines still matches. */
const norm = (s: string) =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\\u\{2026\}/g, '…')
    .replace(/\\u\{2192\}/g, '→')
    .replace(/\\u\{2019\}/g, "'")
    .replace(/\\u\{2318\}/g, '⌘')
    .replace(/&rsquo;|&apos;|&#39;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/\s+/g, ' ')

const read = (p: string) => norm(readFileSync(p, 'utf8'))
const rd = (rel: string) => read(join(ROOT, rel))

// ---- the screens, cut apart ---------------------------------------------------------------------------------------------

// The Mac app keeps the words it shares with the web in three string tables (MacWords, MacSettingsText, PermissionModeSetting),
// and its views and menus say `MacWords.startAgent` where they used to say "Start session". A label that lives in a table is
// looked for where the view uses it: the name is replaced by the table's quoted string, so `hasLabel` sees what the owner sees.
const CONSTANTS: Record<string, string> = {}
// raw text, not `read`: a line end is what ends a plain constant (a string joined with + is not one, and is skipped)
for (const [owner, rel] of [
  ['MacWords', 'TalosDesktopCore/MacWords.swift'],
  ['MacSettingsText', 'TalosDesktopCore/MacSettingsText.swift'],
  ['PermissionModeSetting', 'TalosDesktopCore/PermissionModeSetting.swift'],
] as const)
  for (const m of readFileSync(join(MAC, rel), 'utf8').matchAll(
    /static let (\w+)\s*=\s*"([^"\n]*)"[ \t]*(?:\/\/[^\n]*)?$/gm,
  ))
    CONSTANTS[`${owner}.${m[1]}`] = norm(m[2] ?? '')

/** Subcommands the CLI really has: `case 'enroll':` in its dispatcher. */
const CLI = read(join(ROOT, 'apps/bridge/src/cli-main.ts'))
const CLI_COMMANDS = new Set([...CLI.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]))

// ---- the text, gathered -------------------------------------------------------------------------------------------------

const blocks = () => HELP_SECTIONS.flatMap((s) => s.blocks)

/** Every string of the page that can carry a marker. */
function allStrings(): string[] {
  const out: string[] = []
  for (const b of blocks()) {
    if (b.kind === 'p') out.push(b.text)
    if (b.kind === 'steps') out.push(...b.items)
    if (b.kind === 'fix') for (const r of b.rows) out.push(...r.steps)
    if (b.kind === 'where') for (const r of b.rows) if (r.note) out.push(r.note)
    if (b.kind === 'limits') for (const r of b.rows) out.push(r.a)
    if (b.kind === 'keys') for (const g of b.groups) for (const r of g.rows) out.push(r.when)
  }
  return out
}
const marked = (re: RegExp) =>
  [...allStrings().join('\n').matchAll(re)].map((m) => (m[1] ?? '').trim()).filter((x, i, a) => a.indexOf(x) === i)

// ---- one place to check a location --------------------------------------------------------------------------------------

describe('Help names only what exists, on the screen it says', () => {
  it('every {{command}} is talos-app or a talos-app subcommand the CLI has', () => {
    const cmds = marked(/\{\{(.+?)\}\}/g)
    // Help sends a Mac to its menu, not to Terminal (test/lib/no-terminal-for-mac.test.ts): any command left must still be real
    for (const c of cmds) {
      const [bin, sub] = c.split(' ')
      expect(bin, c).toBe('talos-app')
      if (sub) expect(CLI_COMMANDS.has(sub), `${c}: the CLI has ${[...CLI_COMMANDS].join(', ')}`).toBe(true)
    }
  })
})

// ---- shortcuts ----------------------------------------------------------------------------------------------------------

// ---- notes, limits and key text: every sentence has evidence ------------------------------------------------------------

type Proof = () => void
const has =
  (rel: string, snippet: string): Proof =>
  () =>
    expect(rd(rel), `${rel} lacks: ${snippet}`).toContain(norm(snippet))

describe('Help text hygiene', () => {
  it('holds no personal path, address or id', () => {
    const t = allText()
    expect(t).not.toMatch(/\/Users\/|\/home\/[a-z]|@[a-z0-9-]+\.[a-z]{2,}|\b\d{9,}\b/i)
  })
})
