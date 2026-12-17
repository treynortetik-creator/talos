// @vitest-environment jsdom
import type { ThreadT } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import { PhoneHeader } from '../../src/features/phone/PhoneHeader.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

it('the phone menu button does not claim unread messages that sit only in an archived thread', async () => {
  const client = setup()
  const [here] = client.store.getState().threads as ThreadT[]
  const old: ThreadT = {
    id: 'old',
    name: 'Old',
    kind: 'fixed',
    order: 9,
    notify: 'all',
    archived: true,
    created_at: '2026-10-28T00:00:00.000Z',
  }
  act(() => client.store.setState((s) => ({ threads: [...s.threads, old], unread: { old: 3 } })))
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <PhoneHeader thread={here as ThreadT} state={undefined} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  expect(screen.queryByTestId('phone-menu-badge')).toBeNull()
  expect(screen.getByTestId('phone-menu-button').getAttribute('aria-label')).toBe('Open menu')
})
