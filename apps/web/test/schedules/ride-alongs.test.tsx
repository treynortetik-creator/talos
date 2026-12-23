// Three small schedules findings from the bug hunt (docs/audits/2026-11-10-bughunt-web.md, "smaller notes"): a heartbeat run
// with a date-only key shown as a clock time, fix steps found in any number before a ". ", and a catch-up check that kept a
// hand-written job from being renamed.
import type { ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { job } from './variants.ts'

afterEach(cleanup)

describe('renaming a job whose catch-up is under 15 minutes', () => {
  function mountEdit(catchupMin: number) {
    const schedule: ScheduleT = job({
      id: 'hand-written',
      name: 'Hand written',
      catchup_min: catchupMin,
      editable: true,
      read_only_reason: null,
    })
    const detail: ScheduleDetailT = {
      schedule,
      prompt: 'Do it.',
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
    return calls
  }
  const submit = () => screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ })

  it('goes through: an untouched catch-up is not re-judged', async () => {
    const calls = mountEdit(5)
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Renamed')
    await userEvent.click(submit())
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ op: 'update', id: 'hand-written', set: { name: 'Renamed' } })
  })
})
