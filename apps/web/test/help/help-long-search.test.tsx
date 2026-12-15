// A long unbroken search in first-run Help wraps inside the page instead of running off a phone screen (#932).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { HelpScreen } from '../../src/features/help/HelpScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

describe('a long Help search with no match', () => {
  it('wraps the line that quotes the search', () => {
    render(
      <ClientProvider client={setup()}>
        <MemoryRouter>
          <HelpScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'W'.repeat(200) } })
    const line = screen.getByTestId('help-empty').querySelector('p') as HTMLElement
    expect(line.textContent).toContain('W'.repeat(200))
    expect(line.className).toContain('[overflow-wrap:anywhere]')
  })
})
