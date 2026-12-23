// Job memory on the schedule form: a checkbox, off by default, on create and on edit. It goes in the proposal only when it is
// on (create) or when the owner changed it (edit), like every other field; the scheduler never sees it.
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

const submitButton = () => screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ })

function mount(memory?: boolean, over: Partial<ScheduleT> = {}) {
  const client = createFakeClient()
  const calls: ScheduleChangeT[] = []
  vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
    calls.push(change)
    return { clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1' }
  })
  if (memory === undefined) {
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    return calls
  }
  const schedule: ScheduleT = job({
    id: 'weekly-cleanup',
    name: 'Weekly cleanup',
    editable: true,
    read_only_reason: null,
    ...(memory ? { memory: true } : {}),
    ...over,
  })
  const detail: ScheduleDetailT = {
    schedule,
    prompt: 'Tidy up.',
    prompt_truncated: false,
    guard: null,
    next_runs: [],
    runs: [],
  }
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ScheduleForm mode="edit" schedule={schedule} detail={detail} onCancel={() => {}} onDone={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  return calls
}

describe('the form', () => {
  it('create: the box is off by default and the proposal has no memory field', async () => {
    const calls = mount()
    const box = screen.getByRole('checkbox', { name: /Remember between runs/ }) as HTMLInputElement
    expect(box.checked).toBe(false)
    await userEvent.type(screen.getByLabelText('Name'), 'Weekly digest')
    await userEvent.type(screen.getByLabelText('What to do'), 'Summarise the week.')
    await userEvent.click(submitButton())
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]?.op === 'create' && 'memory' in calls[0].draft).toBe(false)
  })

  it('create: ticking the box sends memory:true, and the box says what is kept', async () => {
    const calls = mount()
    const box = screen.getByRole('checkbox', { name: /Remember between runs/ })
    expect(box.closest('label, div')?.textContent).toMatch(/last 3 results/)
    expect(box.closest('label, div')?.textContent).toMatch(/2 KB/)
    await userEvent.click(box)
    await userEvent.type(screen.getByLabelText('Name'), 'Weekly digest')
    await userEvent.type(screen.getByLabelText('What to do'), 'Summarise the week.')
    await userEvent.click(submitButton())
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ op: 'create', draft: { memory: true } })
  })

  it('edit: a job with memory on shows the box on; clearing it sends memory:false, and a rename alone does not mention it', async () => {
    const calls = mount(true)
    const box = screen.getByRole('checkbox', { name: /Remember between runs/ }) as HTMLInputElement
    expect(box.checked).toBe(true)
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Weekly tidy')
    await userEvent.click(submitButton())
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(JSON.stringify(calls[0])).not.toContain('memory')
    cleanup()
    const calls2 = mount(true)
    await userEvent.click(screen.getByRole('checkbox', { name: /Remember between runs/ }))
    await userEvent.click(submitButton())
    await waitFor(() => expect(calls2).toHaveLength(1))
    expect(calls2[0]).toMatchObject({ set: { memory: false } })
  })
})
