// A bare `Bash` in Allowed tools: the reason has to show on that field and the field gets the focus (#1781).
import { ScheduleChange, type ScheduleChangeT, type ScheduleDetailT, type ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fieldOfPath } from '../../src/features/schedules/logic.ts'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { job } from './variants.ts'

afterEach(cleanup)

const WORDS = 'Bash needs a command prefix, like Bash(echo:*)'

function mountEdit(reject?: unknown) {
  const schedule: ScheduleT = job({
    id: 'weekly-cleanup',
    name: 'Weekly cleanup',
    runner: 'headless',
    permissions: 'restricted',
    allowed_tools: ['Read'],
    editable: true,
    read_only_reason: null,
  })
  const detail: ScheduleDetailT = {
    schedule,
    prompt: 'Tidy up.',
    prompt_truncated: false,
    guard: null,
    next_runs: [],
    runs: [],
  }
  const client = createFakeClient()
  const calls: ScheduleChangeT[] = []
  vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
    calls.push(change)
    if (reject) throw reject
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

async function typeTools(text: string) {
  const box = screen.getByLabelText('Allowed tools')
  await userEvent.clear(box)
  await userEvent.type(box, text)
  await userEvent.click(screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ }))
  return box
}

describe('a bare Bash in Allowed tools', () => {
  it('shows its reason on the field and focuses it, and sends nothing', async () => {
    const calls = mountEdit()
    const box = await typeTools('Read\nBash')
    expect(await screen.findByText(WORDS)).toBeTruthy()
    expect(box.getAttribute('aria-invalid')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(calls).toHaveLength(0)
  })

  it('a Bash with a prefix still goes through', async () => {
    const calls = mountEdit()
    await typeTools('Bash(echo:*)')
    await waitFor(() => expect(calls).toHaveLength(1))
  })

  it('a refusal from the Mac for allowed_tools lands on the field too', async () => {
    const refusal = new TalosClientError('schedule_invalid', 'schedule_invalid: allowed_tools: nope', [
      { path: 'allowed_tools', message: WORDS },
    ])
    const calls = mountEdit(refusal)
    const box = await typeTools('Grep')
    expect(await screen.findByText(WORDS)).toBeTruthy()
    expect(box.getAttribute('aria-invalid')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(calls).toHaveLength(1)
  })
})

describe('where a server path lands', () => {
  it.each([
    ['allowed_tools', 'tools'],
    ['draft.allowed_tools', 'tools'],
    ['set.allowed_tools', 'tools'],
    ['draft.catchup_min', 'catchup'],
    ['draft.name', 'name'],
  ])('%s is the %s field', (path, field) => {
    expect(fieldOfPath(path)).toBe(field)
  })

  it('the shared schema refuses a bare Bash, with the words', () => {
    const r = ScheduleChange.safeParse({
      op: 'update',
      id: 'weekly-cleanup',
      base_etag: `sha256:${'a'.repeat(64)}`,
      set: { allowed_tools: ['Bash'] },
    })
    expect(r.success).toBe(false)
    expect(JSON.stringify(r.error?.issues)).toContain(WORDS)
  })
})
