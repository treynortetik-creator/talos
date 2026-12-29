import { expect, test } from 'bun:test'
import { killLabelProblem } from '../src/tools/card-kill-label.ts'

test('a second choice cannot be mistaken for cancellation', () => {
  expect(killLabelProblem('No, use mosslight')).not.toBeNull()
  expect(killLabelProblem('No, keep it')).toBeNull()
})
