// The search in Help forgives one slip a word and missing accents, only when nothing holds the words as typed (#1668).
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { HelpScreen } from '../../src/features/help/HelpScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

it('finds "quiet hours" for "queit huors"', () => {
  renderWith(<HelpScreen />, setup({}), '/help', '/help')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'queit huors' } })
  const rows = screen.getAllByTestId('help-where-row').map((r) => r.textContent?.toLowerCase() ?? '')
  expect(rows.some((r) => r.includes('quiet hours'))).toBe(true)
})
