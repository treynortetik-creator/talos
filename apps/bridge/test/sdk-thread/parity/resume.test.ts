import { describe, expect, test } from 'bun:test'
import { parityDrivers } from './drivers.ts'
import { scenarios } from './scenarios.ts'

describe.each(parityDrivers())('%s resume', (_runtime, open) => {
  for (const row of scenarios.resume) {
    test(row.name, async () => {
      const driver = await open()
      const observed = await driver.resume(row.input)
      expect(observed).toEqual(row.expected)
    })
  }
})
