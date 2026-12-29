// gate-reads: packages/protocol/fixtures/permission-rule-grammar.json
// What a permission card shows, and what may never change what is approved.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  alwaysAllowed,
  composePermissionCard,
  ordinaryCommand,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
} from '../src/index.ts'
import { permissionRuleProblem } from '../src/thread-folder-settings.ts'

describe('permission explain', () => {
  it('only plain commands are ordinary; anything a shell or an option could turn is not', () => {
    const yes = ['git status', 'git config user.name']
    const no = [
      'git -c core.pager=x log',
      'git config --unset user.name',
      'cat ~/.aws/credentials',
      'ls $(x)',
      'ls; make',
      'git add .env',
      'git push',
      'sort -o a b',
    ]
    expect(yes.filter((c) => !ordinaryCommand(c))).toEqual([])
    expect(no.filter(ordinaryCommand)).toEqual([])
  })
})

describe('permission rule grammar', () => {
  // The grammar a thread folder's carried permission rules are held to (permissionRuleProblem), against shared vectors: a rule that
  // fails it refuses the thread session's start (never dropped). Every rule real Claude Code 2.1.322 skipped (with a start-blocking
  // dialog) fails it.
  const vectors = JSON.parse(
    readFileSync(join(__dirname, '..', 'fixtures', 'permission-rule-grammar.json'), 'utf8'),
  ) as {
    cases: Array<{ rule: string; carried: boolean; claude_code_2_1_322?: string }>
  }

  describe('permissionRuleProblem', () => {
    it('every vector: carried, or refuses the start', () => {
      for (const c of vectors.cases)
        expect(permissionRuleProblem(c.rule) === null, JSON.stringify(c.rule)).toBe(c.carried)
    })
  })
})

const NOW = Date.parse('2026-10-28T15:00:00.000Z')
const card = (preview: string, description = 'd', tool = 'Bash') =>
  composePermissionCard({
    request: { request_id: 'abcde', tool_name: tool, description, input_preview: preview },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
  })

describe('invisible classes', () => {
  // Unlisted invisible code points are what a padded command hides behind (permission-hook review R1-1): the shared invisible
  // check catches whole classes, not a list, and the app's revealHidden is built from the same source.
  const cp = (n: number) => String.fromCodePoint(n)
  const req = (command: string) => ({
    request_id: 'abcde',
    tool_name: 'Bash',
    description: 'd',
    input_preview: JSON.stringify({ command }),
  })

  describe('invisible code points are hidden, by class', () => {
    it('each is shown as a visible marker and the card keeps Allow: the owner sees every character (owner call)', () => {
      for (const n of [0xe0080, 0xe01f0, 0x13430, 0xfffc, 0x3164, 0x2800, 0x115f, 0x1160, 0xffa0]) {
        const c = card(req(`git status${cp(n)}; rm -rf ~`).input_preview)
        expect(c.body, n.toString(16)).toContain(`[U+${n.toString(16).toUpperCase()}]`)
        expect(permissionCardAllowsPrimary(c), n.toString(16)).toBe(true)
      }
      // ANSI ESC as the raw character (a Bash command shown as text carries it unescaped)
      const esc = card(`git status${cp(0x1b)}[2K; rm -rf ~`)
      expect(esc.body).toContain('[U+001B]')
      expect(permissionCardAllowsPrimary(esc)).toBe(true)
      expect(permissionHiddenReasons(req('git status; ls'))).toEqual([])
    })
  })
})

describe('always allow push', () => {
  const grant = (...kinds: string[]) => kinds.map((kind) => ({ kind, destination: null })) as never

  describe('always allowed: push and deploy', () => {
    it('a push grant covers push only, never deploy', () => {
      expect(alwaysAllowed(grant('push'), 'push')).toBe(true)
      expect(alwaysAllowed(grant('push'), 'deploy')).toBe(false)
    })
    it('a grant with a destination (a narrower scope) never counts for the broader kind', () => {
      expect(alwaysAllowed([{ kind: 'deploy', destination: 'x' }] as never, 'push')).toBe(false)
    })
  })
})
