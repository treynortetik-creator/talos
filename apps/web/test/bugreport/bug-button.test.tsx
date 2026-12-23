// Legacy bug-report placements on screens with a tab bar, header, or empty corner.
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const open = vi.fn(async () => {})
vi.mock('../../src/features/bugreport/store.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/bugreport/store.ts')>()),
  openBugReport: () => open(),
}))

import { MemoryRouter } from 'react-router'
import { BUG_PLACEMENT_KEY, BugCornerButton, BugHeaderButton } from '../../src/features/bugreport/BugButton.tsx'
import { BottomBar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

const at = (search: string) => window.history.replaceState(null, '', `/${search}`)
const both = () =>
  render(
    <ClientProvider client={createFakeClient()}>
      <MemoryRouter>
        <BugHeaderButton />
        <BottomBar />
        <BugCornerButton />
      </MemoryRouter>
    </ClientProvider>,
  )
const bugs = () => screen.getAllByRole('button', { name: 'Report a bug' })

beforeEach(() => {
  localStorage.removeItem(BUG_PLACEMENT_KEY)
  at('')
  open.mockClear()
})
afterEach(() => cleanup())

describe('Report a bug button', () => {
  it('a tap opens the reporter; the button is marked so the picture leaves it out', async () => {
    both()
    for (const x of bugs()) expect(x.hasAttribute('data-no-capture')).toBe(true)
    const b = within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Report a bug' })
    await act(async () => userEvent.click(b))
    expect(open).toHaveBeenCalledTimes(1)
  })
})
