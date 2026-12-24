// #1629: How to fix hands the scheduler to Talos from the app, behind a confirm.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { HealthBanner } from '../../src/features/schedules/Health.tsx'
import { pickBanner } from '../../src/features/schedules/logic.ts'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, issue, job, snap } from './variants.ts'

afterEach(cleanup)

async function openFix() {
  const snapshot = snap({
    schedules: [job({ id: 'old-job', changed_outside: true, today: 'not_due' })],
    health: health({
      state: 'stuck',
      issues: [
        issue('session_runner_conflict', 'Timers are on.', 'At the Mac run `~/.local/bin/talos-app schedules adopt`.'),
      ],
    }),
  })
  const client = createFakeClient()
  client.store.setState((s) => ({ schedules: { ...s.schedules, snapshot } }))
  const notices: string[] = []
  const banner = pickBanner(snapshot, 'Nova')
  if (!banner) throw new Error('no banner')
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <HealthBanner banner={banner} snapshot={snapshot} onNotice={(t) => notices.push(Object(t).text ?? t)} />
      </MemoryRouter>
    </ClientProvider>,
  )
  await userEvent.click(screen.getByRole('button', { name: 'How to fix' }))
  const button = await screen.findByRole('button', { name: 'Let Talos run my jobs' })
  expect(screen.getByTestId('fix-sheet').textContent).not.toMatch(/Terminal|schedules adopt/)
  await userEvent.click(button)
  return { client, notices }
}
const taken = (c: ReturnType<typeof createFakeClient>) =>
  c.sent.filter((f) => f.type === 'schedule.control' && f.action === 'take_over' && f.schedule_id === null).length

it('says what goes on hold, sends nothing before the confirm, then sends take_over and says to restart the agent', async () => {
  const { client, notices } = await openFix()
  expect(screen.getByTestId('fix-sheet').textContent).toContain('1 job you have not approved yet goes on hold')
  expect(taken(client)).toBe(0)
  await userEvent.click(screen.getByRole('button', { name: 'Yes, let Talos run them' }))
  await waitFor(() => expect(notices.join()).toContain('Restart your agent'))
  expect(taken(client)).toBe(1)
})

it('a refusal stays in the sheet, and only then come the steps by hand', async () => {
  const { client, notices } = await openFix()
  vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(new Error('Nothing was changed: x.'))
  await userEvent.click(screen.getByRole('button', { name: 'Yes, let Talos run them' }))
  expect((await screen.findByTestId('take-over-error')).textContent).toContain('Nothing was changed')
  expect(screen.getByTestId('fix-sheet').textContent).toContain('schedules adopt')
  expect(notices).toEqual([])
})

it('the first Save does it too, and asks first when a job that runs today would go on hold', async () => {
  const client = createFakeClient()
  const snapshot = snap({
    schedules: [job({ id: 'old-job', changed_outside: true, today: 'not_due', enabled: true })],
    health: health({ state: 'stuck', issues: [issue('session_runner_conflict', 'Timers are on.')] }),
  })
  client.store.setState((s) => ({ schedules: { ...s.schedules, snapshot } }))
  client.schedules.setSavesInForm(true)
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ScheduleForm mode="create" />
      </MemoryRouter>
    </ClientProvider>,
  )
  await userEvent.type(screen.getByLabelText('Name'), 'Weekly digest')
  await userEvent.type(screen.getByLabelText('What to do'), 'Summarise the week.')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(await screen.findByText(/1 job you have not approved yet goes on hold/)).toBeTruthy()
  expect(client.sent.filter((f) => String(f.type).startsWith('schedule.'))).toEqual([])
  await userEvent.click(screen.getByRole('button', { name: 'Save and let Talos run them' }))
  expect(await screen.findByTestId('saved-line')).toBeTruthy()
  expect(client.sent.filter((f) => String(f.type).startsWith('schedule.')).map((f) => f.type)).toEqual([
    'schedule.control',
    'schedule.patch',
  ])
  expect(taken(client)).toBe(1)
})
