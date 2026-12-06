import { describe, expect, test } from 'bun:test'
import { parityDrivers } from './drivers.ts'
import { scenarios } from './scenarios.ts'

describe.each(parityDrivers())('%s cut', (runtime, open) => {
  for (const row of scenarios.cut) {
    test(row.name, async () => {
      const driver = await open()
      const observed = await driver.cut(row.input)
      expect<{ rerun: boolean; notice?: string }>(observed).toEqual(
        runtime === 'sdk' && row.afterObservedTool ? row.afterObservedTool : row.expected,
      )
    })
  }
})
