// The health banner ("N jobs changed outside the app and are on hold") scrolls with the list. Pinned above it, at a phone
// width with Largest text it filled most of the screen and left about one and a half rows (#1860).
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider, EMPTY_PRESENCE } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { VARIANTS } from './variants.ts'

afterEach(cleanup)

describe('Schedules health banner', () => {
  it('sits inside the scrolling job list, not pinned above it', () => {
    const client = createFakeClient()
    client.store.setState((s) => ({
      ...s,
      connection: 'online',
      presence: { ...EMPTY_PRESENCE, bridge_online: true },
      schedules: { ...s.schedules, snapshot: VARIANTS.stuck(), status: 'ready', error: null, cacheChecked: true },
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules']}>
          <SchedulesScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    act(() => {})
    const banner = screen.getByTestId('health-banner')
    expect(banner.closest('[aria-label="Scheduled jobs"]')).not.toBeNull()
  })
})
