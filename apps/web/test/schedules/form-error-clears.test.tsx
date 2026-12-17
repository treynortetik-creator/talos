// #1861: a field's error ("Give the job a name.") goes away as soon as the field has a value, not on the next Save.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

describe('ScheduleForm field errors', () => {
  it('clears the name and prompt errors once those fields have a value', async () => {
    render(
      <ClientProvider client={createFakeClient()}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByText('Give the job a name.')).toBeTruthy()
    expect(screen.getByText('Say what the job should do.')).toBeTruthy()
    await userEvent.type(screen.getByLabelText('Name'), 'N')
    expect(screen.queryByText('Give the job a name.')).toBeNull()
    expect(screen.getByText('Say what the job should do.')).toBeTruthy()
    await userEvent.type(screen.getByLabelText('What to do'), 'Look.')
    expect(screen.queryByText('Say what the job should do.')).toBeNull()
  })
})
