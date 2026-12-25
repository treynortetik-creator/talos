// Talos Help names only commands the CLI has, and holds nothing personal.
// gate-reads: apps/bridge/src/cli-main.ts apps/web/src/features/help/content.ts
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { allText, HELP_SECTIONS } from '../../src/features/help/content.ts'

describe('Talos Help', () => {
  it('every {{command}} is talos-app or a talos-app subcommand the CLI has', () => {
    const cli = readFileSync(resolve(import.meta.dirname, '../../../bridge/src/cli-main.ts'), 'utf8')
    const has = new Set([...cli.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]))
    for (const [, command = ''] of JSON.stringify(HELP_SECTIONS).matchAll(/\{\{(.+?)\}\}/g)) {
      const [bin, sub] = command.trim().split(' ')
      expect(bin, command).toBe('talos-app')
      if (sub) expect(has.has(sub), command).toBe(true)
    }
  })

  it('holds no personal path, address or id', () => {
    expect(allText()).not.toMatch(/\/Users\/|\/home\/[a-z]|@[a-z0-9-]+\.[a-z]{2,}|\b\d{9,}\b/i)
  })
})
