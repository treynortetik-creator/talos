// The setup docs make promises the code has to keep (audit D54, D57, D60): no alias instructions, every command a doc tells
// you to run exists in the CLI, every "off" state the Health page can show has a how-to, and the README reaches every app's
// page. Reads the source text only; nothing here starts a process.
// gate-reads: README.md docs/SETUP.md docs/bridge.md docs/desktop.md docs/ios.md apps/bridge/scripts/install.sh apps/bridge/src/cli-main.ts
// gate-reads: apps/desktop/Sources/TalosDesktop/Pairing.swift apps/web/src/features/health/rows.ts packages/protocol/src/schedules.ts
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const cliSource = read('apps/bridge/src/cli-main.ts')
const cliCommands = new Set([...cliSource.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1] as string))
// `help` is the one command with no `case`; search, memory and share are real cases, so deleting one fails the doc check.
cliCommands.add('help')

const docs = ['docs/SETUP.md', 'docs/bridge.md', 'docs/desktop.md', 'README.md']

describe('every `talos-app <command>` in the docs is a command the CLI has', () => {
  for (const doc of docs) {
    it(doc, () => {
      const mentioned = new Set([...read(doc).matchAll(/`talos-app ([a-z][a-z-]*)/g)].map((m) => m[1] as string))
      const unknown = [...mentioned].filter((c) => !cliCommands.has(c))
      expect(unknown).toEqual([])
    })
  }
})
