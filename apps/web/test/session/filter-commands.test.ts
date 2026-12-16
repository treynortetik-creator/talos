// The `/` list's matching rule (T3-style): only after a "/", on the name alone, prefix matches first, then the rest.
import type { InventoryCommandT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { commandBlock, commandRun, filterCommands } from '../../src/features/session/logic.ts'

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
  it('a prefix match keeps list order; the other substring matches follow, in list order', () => {
    expect(names('/co')).toEqual(['compact', 'context', 'config', 'autocompact'])
  })
  it('"/" alone lists everything, in list order', () => {
    expect(names('/')).toEqual(LIST.map((x) => x.name))
  })
  it('is case-insensitive, and the text after the slash is trimmed', () => {
    expect(names('/COMP')).toEqual(['compact', 'autocompact'])
    expect(names('/comp ')).toEqual(['compact', 'autocompact'])
  })
  it('a query that does not start with "/" lists nothing', () => {
    expect(names('comp')).toEqual([])
    expect(names('')).toEqual([])
  })
  it('matches the name only: a word that is only in a description matches nothing', () => {
    expect(names('/summar')).toEqual([])
    expect(names('/polish')).toEqual(['frontend-design:polish'])
  })
  it('the limit cuts the ranked list', () => {
    expect(filterCommands(LIST, '/co', 2).map((x) => x.name)).toEqual(['compact', 'context'])
  })
})

describe('how a command row runs', () => {
  it('a mod-run built-in says Runs here with the mod online, and is typed into the session without it', () => {
    expect(commandRun(c('compact'), true)).toMatchObject({ text: 'Runs here', warning: '' })
    expect(commandRun(c('compact'), false)).toMatchObject({ text: 'Typed into the session', warning: '' })
  })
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
  it('a built-in a skill also uses is typed, with a warning the owner can tap through', () => {
    const all = [c('context'), c('context', 'user')]
    expect(commandBlock(all[0] as InventoryCommandT, true, all)).toEqual({
      disabled: false,
      reason: '',
      badge: 'Typed into the session',
      warning: 'Runs the built-in /context',
    })
  })
  it('a skill goes as a message', () => {
    expect(commandRun(c('release-notes', 'user'), false)).toMatchObject({ text: 'Sends as message' })
  })
  it('a skill badge in the / picker reads the same as the Settings row', () => {
    expect(commandBlock(c('release-notes', 'user'), false).badge).toBe(
      commandRun(c('release-notes', 'user'), false).text,
    )
    expect(commandBlock(c('release-notes', 'user'), false).badge).toBe('Sends as message')
  })
})
