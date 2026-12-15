// A 60-character job name wraps in the edit heading and the heading can shrink, so it stays inside the editor (#927).
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

describe('the edit heading of a job with a long name', () => {
  it('can shrink and break inside its header row', async () => {
    const client = createFakeClient()
    const id = (await client.schedules.listSchedules()).schedules[0]?.id as string
    const { detail } = await client.schedules.getSchedule(id, null)
    const name = 'W'.repeat(60)
    const long = { ...detail, schedule: { ...detail.schedule, name } }
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="edit" schedule={long.schedule} detail={long} onCancel={vi.fn()} onDone={vi.fn()} />
        </MemoryRouter>
      </ClientProvider>,
    )
    const h1 = screen.getByRole('heading', { level: 1, name: `Edit ${name}` })
    expect(h1.className).toContain('min-w-0')
    expect(h1.className).toContain('[overflow-wrap:anywhere]')
  })
})
