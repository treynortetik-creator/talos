// A long unmatched query echoed in the phone thread menu wraps inside it (#876).
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ThreadSearchResults } from '../../src/features/threads/ThreadSearch.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

describe('an unmatched long search in the thread menu', () => {
  it('wraps the Nothing found line', async () => {
    const query = 'W'.repeat(200)
    renderWith(<ThreadSearchResults query={query} onPick={() => {}} />, setup())
    const line = await screen.findByText(/Nothing found/)
    expect(line.textContent).toContain(query)
    expect(line.className).toContain('[overflow-wrap:anywhere]')
  })
})
