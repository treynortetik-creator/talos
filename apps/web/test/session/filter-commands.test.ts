// The `/` list's matching rule (T3-style): only after a "/", on the name alone, prefix matches first, then the rest.
import type { InventoryCommandT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { commandBlock, filterCommands } from '../../src/features/session/logic.ts'

const c = (name: string, source: InventoryCommandT['source'] = 'builtin', description = ''): InventoryCommandT => ({
  name,
  description,
  source,
  route: source === 'builtin' ? 'control' : 'message',
})

// a realistic list: built-ins, a skill whose name holds "comp", and rows whose DESCRIPTION holds it
const LIST: InventoryCommandT[] = [
  c('clear', 'builtin', 'Start a new conversation'),
  c('autocompact', 'user', 'Compact on a schedule'),
  c('compact', 'builtin', 'Free context by summarising'),
  c('context', 'builtin', 'Show context usage; compare windows'),
  c('config', 'builtin', 'Open the settings and compare options'),
  c('release-notes', 'user', 'Draft notes, composed from merged PRs'),
  c('frontend-design:polish', 'plugin', 'Polish a UI'),
]
const names = (q: string) => filterCommands(LIST, q).map((x) => x.name)

describe('filterCommands', () => {
  it('"/comp" lists exactly /compact and /autocompact, prefix first, never a row whose description holds it', () => {
    expect(names('/comp')).toEqual(['compact', 'autocompact'])
  })
  it('the name itself comes first, whatever the list order: Enter on "/review" never runs "/review-pr"', () => {
    const list = [
      c('review-pr', 'user'),
      c('x-review'),
      c('Review', 'plugin'),
      c('review', 'user'),
      c('review', 'plugin'),
    ]
    const rows = (q: string, limit?: number) => filterCommands(list, q, limit).map((x) => `${x.source}:${x.name}`)
    expect(rows('/review')).toEqual([
      'user:review',
      'plugin:review',
      'plugin:Review',
      'user:review-pr',
      'builtin:x-review',
    ])
    expect(rows('/Review')[0]).toBe('plugin:Review')
    expect(rows('/review', 1)).toEqual(['user:review'])
    expect(rows('/revie')[0]).toBe('user:review-pr')
  })
})

describe('how a command row runs', () => {
  it('a built-in the mod does not run is typed with the mod online too, and is never disabled or refused', () => {
    const permissions: InventoryCommandT = { ...c('permissions'), route: 'local_only' }
    for (const online of [true, false])
      expect(commandBlock(permissions, online)).toEqual({
        disabled: false,
        reason: '',
        badge: 'Typed into the session',
        warning: '',
      })
  })
})
