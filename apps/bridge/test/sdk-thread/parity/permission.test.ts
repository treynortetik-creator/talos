import { describe, expect, test } from 'bun:test'
import { parityDrivers } from './drivers.ts'
import { scenarios } from './scenarios.ts'

describe.each(parityDrivers())('%s permission', (runtime, open) => {
  for (const row of scenarios.permission) {
    test(row.name, async () => {
      const driver = await open()
      expect(await driver.permission(row.input)).toEqual(row.expected)
    })
  }
})
