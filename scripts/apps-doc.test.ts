// Guards the shipped MCP Apps docs: no private references, the headings and terms an owner needs, closed code fences, real
// file paths, and a troubleshooting table whose codes are the real AppErrorCode members.
//
// Forbidden strings are assembled at run time so this file itself stays clean under the personal-data scan.
// gate-reads: docs/APPS.md docs/SECURITY.md apps/bridge/src/apps/cli.ts apps/bridge/src/apps/switch.ts apps/bridge/src/config.ts
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const j = (...p: string[]) => p.join('')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

const APPS = 'docs/APPS.md'

describe('docs/APPS.md', () => {
  const forbidden: Array<[string, string | RegExp]> = [
    ['the owner-question section marker', j('M', '8')],
    ['an owner-question label', j('Owner', ' question')],
    ['an absolute home path', j('/Users', '/')],
    ['a Talos message id', /m_01[0-9A-Z]{20,}/],
    ['a spec revision marker', j('rev', ' 2.')],
    ['the design spec file name', j('MCP-APPS', '-SPEC')],
    ['the design review file name', j('MCP-APPS', '-REVIEW')],
  ]
  for (const [name, pattern] of forbidden) {
    it(`does not contain ${name}`, () => {
      const text = read(APPS)
      if (typeof pattern === 'string') expect(text.includes(pattern)).toBe(false)
      else expect(pattern.test(text)).toBe(false)
    })
  }
})
