// The `/` list of an SDK session: T3's parse and dedupe of the SDK's command list, shaped as the SessionInventory the picker draws.
import { describe, expect, test } from 'bun:test'
import { SessionInventory } from '@talos-app/protocol'
import {
  dedupeSlashCommands,
  inventoryFromSdkCommands,
  parseClaudeInitializationCommands,
} from '../../src/sdk-thread/command-inventory.ts'

const AT = '2026-12-14T10:00:00.000Z'

describe('parseClaudeInitializationCommands', () => {
  test('keeps the name, description and argument hint; drops a row with no usable name', () => {
    const out = parseClaudeInitializationCommands([
      { name: ' mine-this ', description: ' My skill ', argumentHint: '<file>' },
      { name: '   ' },
      { name: 42 },
      { description: 'nameless' },
    ])
    expect(out).toEqual([{ name: 'mine-this', description: 'My skill', input: { hint: '<file>' } }])
  })

  test('an argument hint an older CLI sent as an array is ignored, not kept', () => {
    expect(parseClaudeInitializationCommands([{ name: 'x', argumentHint: ['a', 'b'] }])).toEqual([{ name: 'x' }])
  })

  test('no list is no commands', () => {
    expect(parseClaudeInitializationCommands(undefined)).toEqual([])
  })
})

describe('dedupeSlashCommands', () => {
  test('a name that differs only in case is one command, with the first spelling', () => {
    const out = dedupeSlashCommands([{ name: 'Review' }, { name: 'review' }, { name: 'REVIEW' }])
    expect(out).toEqual([{ name: 'Review' }])
  })

  test('the first row wins, and a later one only fills what the first lacks', () => {
    const out = dedupeSlashCommands([
      { name: 'ship', description: 'First words' },
      { name: 'SHIP', description: 'Second words', input: { hint: '<branch>' } },
    ])
    expect(out).toEqual([{ name: 'ship', description: 'First words', input: { hint: '<branch>' } }])
  })

  test('a built-in mark on either row is kept', () => {
    expect(dedupeSlashCommands([{ name: 'usage' }, { name: 'usage', builtin: true }])).toEqual([
      { name: 'usage', builtin: true },
    ])
  })
})

describe('inventoryFromSdkCommands', () => {
  const inv = inventoryFromSdkCommands(
    [
      { name: 'mine-this', description: 'My skill', argumentHint: '' },
      { name: 'MINE-this', description: 'Again' },
      { name: 'acme:deploy', description: 'A plugin command' },
      { name: 'review', builtin: true, description: 'Review a PR' },
      { name: 'has space' },
    ],
    AT,
  )
  const row = (name: string) => inv.commands.find((c) => c.name === name)

  test('fits the SessionInventory the app reads', () => {
    expect(SessionInventory.safeParse(inv).success).toBe(true)
    expect(inv.at).toBe(AT)
  })

  test('a skill is a user row run as a message, a plugin command is a plugin row, the SDK’s own is a built-in', () => {
    expect(row('mine-this')).toMatchObject({ source: 'user', route: 'message', description: 'My skill' })
    expect(row('acme:deploy')).toMatchObject({ source: 'plugin', plugin: 'acme', route: 'message' })
    expect(row('review')).toMatchObject({ source: 'builtin', route: 'local_only' })
  })

  test('the fixed built-ins stand ahead of the SDK’s rows, and a skill never takes a built-in’s row', () => {
    expect(inv.commands[0]?.source).toBe('builtin')
    expect(row('compact')).toMatchObject({ source: 'builtin', route: 'control' })
    const shadow = inventoryFromSdkCommands([{ name: 'Compact', description: 'a skill with the name' }], AT)
    expect(shadow.commands.filter((c) => c.name.toLowerCase() === 'compact')).toHaveLength(1)
    expect(shadow.commands.find((c) => c.name === 'compact')?.source).toBe('builtin')
  })

  test('a duplicate in case is listed once, and a name that is no command name is dropped', () => {
    expect(inv.commands.filter((c) => c.name.toLowerCase() === 'mine-this')).toHaveLength(1)
    expect(row('has space')).toBeUndefined()
  })

  test('no list still gives the built-ins', () => {
    expect(inventoryFromSdkCommands(undefined, AT).commands.length).toBeGreaterThan(30)
  })
})
