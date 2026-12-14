// #861: an edit that switches to "Days of the month" with a day outside 1 to 31 must be refused, not saved as a rename
// that silently drops the recurrence.
import type { ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { job } from './variants.ts'

afterEach(cleanup)

describe('ScheduleForm edit with an invalid day of the month', () => {
  it('shows the day error and sends nothing', async () => {
    const schedule: ScheduleT = job({ id: 'morning', name: 'Morning check', editable: true, read_only_reason: null })
    const detail: ScheduleDetailT = {
      schedule,
      prompt: 'Look.',
      prompt_truncated: false,
      guard: null,
      next_runs: [],
      runs: [],
    }
    const client = createFakeClient()
    const calls: ScheduleChangeT[] = []
    vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
      calls.push(change)
      return { clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1' }
    })
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="edit" schedule={schedule} detail={detail} onCancel={() => {}} onDone={() => {}} />
        </MemoryRouter>
      </ClientProvider>,
    )
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Monthly check')
    await userEvent.click(screen.getByText('Days of the month'))
    await userEvent.type(screen.getByRole('textbox', { name: 'Days of the month' }), '32')
    await userEvent.click(screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ }))
    expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(/1 to 31/)
    expect(calls).toHaveLength(0)
  })
})
