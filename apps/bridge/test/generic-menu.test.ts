import { expect, test } from 'bun:test'
import { genericMenuRisk } from '../src/generic-menu.ts'

test('a familiar title cannot disguise a payment or deletion', () => {
  expect(genericMenuRisk('Rewind', ['Pay $20', 'Cancel']).menu).toBe('money')
  expect(genericMenuRisk('Remote Control', ['Delete device', 'Cancel']).menu).toBe('destructive')
})

test('only the recognized export choices skip the warning', () => {
  expect(genericMenuRisk('Export conversation', ['Copy to clipboard', 'Save to file']).warning).toBeNull()
  expect(genericMenuRisk('Export conversation', ['Copy to clipboard', 'Keep it']).warning).toBeTruthy()
})
