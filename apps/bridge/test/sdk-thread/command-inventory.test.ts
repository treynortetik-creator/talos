// The `/` list of an SDK session: T3's parse and dedupe of the SDK's command list, shaped as the SessionInventory the picker draws.
import { describe, expect, test } from 'bun:test'
import { inventoryFromSdkCommands } from '../../src/sdk-thread/command-inventory.ts'

const AT = '2026-12-14T10:00:00.000Z'

describe('the list offers only what an SDK session runs (#1626)', () => {
  test('sign-in and sign-out are never listed, in any spelling: Talos refuses to type them', () => {
    const names = inventoryFromSdkCommands([{ name: 'login', builtin: true }, { name: 'Logout' }], AT).commands.map(
      (c) => c.name.toLowerCase(),
    )
    expect(names).not.toContain('login')
    expect(names).not.toContain('logout')
  })
})
