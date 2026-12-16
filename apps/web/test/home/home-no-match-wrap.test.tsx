// A long unbroken search word in the "Nothing here matches" line wraps inside a phone screen (#1580).
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('Home no-match line', () => {
  it('lets a long unbroken word wrap', async () => {
    renderWith(<HomeScreen />, setup({ cards: [makeCard({ title: 'Reply to venue' })] }))
    const word = 'x'.repeat(80)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search' }), word)
    const p = screen.getByTestId('home-no-match').querySelector('p')
    expect(p?.textContent).toContain(word)
    expect(p?.className).toContain('[overflow-wrap:anywhere]')
    expect(p?.className).toContain('max-w-full')
  })
})
