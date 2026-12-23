// Less at rest: a waiting message being edited cannot also be saved for later, and on a touch screen a table is copied from the
// message's own menu.
import { WAITING_EDIT_FEATURE } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { resetComposer } from '../../src/features/composer/composerStore.ts'
import { useWaitingEditStore } from '../../src/features/threads/waitingEditStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  resetComposer()
  useWaitingEditStore.getState().setEdit('general', undefined)
  vi.unstubAllGlobals()
})

const openPlus = () => {
  const plus = screen.getByRole('button', { name: 'Attach' })
  fireEvent.pointerDown(plus, { button: 0, ctrlKey: false })
  fireEvent.click(plus)
}

describe('saving for later while a waiting message is edited', () => {
  it('is not offered, so the words cannot be sent twice', async () => {
    const client = setup({})
    client.store.setState((s) => ({
      presence: { ...s.presence, features: [...(s.presence.features ?? []), WAITING_EDIT_FEATURE] },
    }))
    render(
      <ClientProvider client={client}>
        <Composer threadId="general" />
      </ClientProvider>,
    )
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'book the hotel' } })
    openPlus()
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeTruthy()
    await act(async () => useWaitingEditStore.getState().setEdit('general', { id: 'm1', was: 'book the hotel' }))
    expect(screen.queryByRole('button', { name: 'Save for later' })).toBeNull()
  })
})
