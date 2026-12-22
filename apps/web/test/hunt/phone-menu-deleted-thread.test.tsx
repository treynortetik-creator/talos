// @vitest-environment jsdom
// The phone's menu button goes on claiming unread messages of a thread that was deleted (the archived case is guarded).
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

it('the phone menu button does not claim unread messages of a deleted thread', () => {
  const client = setup()
  const [here] = client.store.getState().threads as ThreadT[]
  // what `ready` leaves in the store after the delete: the relay still counts the thread, the list no longer has it
  act(() => client.store.setState({ unread: { old: 3 } }))
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <PhoneHeader thread={here as ThreadT} state={undefined} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  expect(screen.getByTestId('phone-menu-button').getAttribute('aria-label')).toBe('Open menu')
})
