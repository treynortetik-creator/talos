import { expect, it } from 'vitest'
import { terminalLabels } from '../../src/features/terminal/sessions.ts'

it('hides thread names without changing which terminal opens', () => {
  const rows = ['main', 'b', 'a'].map((id) => ({ id, name: id.toUpperCase() }))
  const shown = terminalLabels(rows, true)
  expect(shown.map((t) => t.id)).toEqual(['main', 'b', 'a'])
  expect(shown.map((t) => t.name)).toEqual(['MAIN', 'Thread 1', 'Thread 2'])
  expect(terminalLabels(rows, false).map((t) => t.name)).toEqual(['MAIN', 'B', 'A'])
})
