// #1243: text typed while a Save is still pending must not vanish behind "Saved.": the fields lock until the answer lands.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

describe('ScheduleForm pending save', () => {
  it('locks the description while the Save is in flight', async () => {
    const client = createFakeClient()
    let release: (v: { clientRef: string; saved?: true }) => void = () => {}
    vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(
      () =>
        new Promise((r) => {
          release = r
        }),
    )
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    await userEvent.type(screen.getByLabelText('Name'), 'Digest')
    await userEvent.type(screen.getByLabelText('What to do'), 'Do it.')
    await userEvent.type(screen.getByLabelText('Description'), 'First')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Sending your change…')
    expect(screen.getByLabelText('Description').matches(':disabled')).toBe(true)
    expect(screen.getByLabelText('Name').matches(':disabled')).toBe(true)
    release({ clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1', saved: true })
    await waitFor(() => expect(screen.getByTestId('saved-line')).toBeTruthy())
  })
})
