import { beforeEach, describe, expect, test } from 'bun:test'
import { parityDrivers } from './drivers.ts'
import { scenarios } from './scenarios.ts'

describe.each(parityDrivers())('%s channel', (_runtime, open) => {
  for (const row of scenarios.channel) {
    describe(row.name, () => {
      let observed: { registered: boolean; allowed: boolean }
      beforeEach(async () => {
        const driver = await open()
        observed = await driver.channel(row.input)
      })
      test('the tool is registered and allowed as expected', () => expect(observed).toEqual(row.expected))
    })
  }
})
