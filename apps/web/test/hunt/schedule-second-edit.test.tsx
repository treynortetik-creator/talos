// #2166: Save a job, an agent changes its prompt while "Saved." is on screen, Back to the form, change only the name, Save.
import type { ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { type FakeSchedulesClient, seedSchedules } from '../../src/lib/fakeSchedules.ts'
import { job } from '../schedules/variants.ts'

afterEach(cleanup)
const row = (over: Partial<ScheduleT> = {}): ScheduleT =>
  job({ id: 'daily-digest', name: 'Daily digest', editable: true, read_only_reason: null, ...over })
const detailOf = (schedule: ScheduleT, prompt: string): ScheduleDetailT => ({
  schedule,
  prompt,
  prompt_truncated: false,
  guard: null,
  next_runs: [],
  runs: [],
})

/** The edit form open on `OLD WORDS`, on a Mac that saves at once; `holds` swaps what that Mac has. */
function mountEdit() {
  const client = createFakeClient()
  const mac = client.schedules as FakeSchedulesClient
  mac.setSavesInForm(true)
  const holds = (s: ScheduleT, prompt: string) => {
    const seed = seedSchedules().snapshot
    mac.setData({ ...seed, schedules: [s] }, { [s.id]: detailOf(s, prompt) })
  }
  const sent: ScheduleChangeT[] = []
  const real = mac.proposeScheduleChange.bind(mac)
  vi.spyOn(mac, 'proposeScheduleChange').mockImplementation((c, t, o) => {
    sent.push(c)
    return real(c, t, o)
  })
  const opened = row({ etag: `sha256:${'a'.repeat(64)}` })
  holds(opened, 'OLD WORDS')
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ScheduleForm
          mode="edit"
          schedule={opened}
          detail={detailOf(opened, 'OLD WORDS')}
          onCancel={() => {}}
          onDone={() => {}}
        />
      </MemoryRouter>
    </ClientProvider>,
  )
  const rename = async (v: string) => {
    const el = await screen.findByLabelText('Name')
    await userEvent.clear(el)
    await userEvent.type(el, v)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByTestId('saved-line')
  }
  return { client, holds, rename, sent }
}
const backToForm = () => userEvent.click(screen.getByRole('button', { name: 'Back to the form' }))
const promptBox = async () => (await screen.findByLabelText('What to do')) as HTMLTextAreaElement
const freshRow = (over: Partial<ScheduleT> = {}) =>
  row({ name: 'First edit', etag: `sha256:${'c'.repeat(64)}`, ...over })

it('a second Save sends only what the owner changed, never the old prompt over the one an agent wrote meanwhile', async () => {
  const { holds, rename, sent } = mountEdit()
  await rename('First edit')
  // the Mac holds the first edit, and then the change another device or an approved agent card made
  holds(row({ name: 'First edit', etag: `sha256:${'c'.repeat(64)}` }), 'NEW WORDS FROM THE AGENT')
  await userEvent.click(screen.getByRole('button', { name: 'Back to the form' }))
  await rename('Second edit')
  await waitFor(() => expect(sent).toHaveLength(2))
  expect(sent[1]).toMatchObject({ op: 'update', set: { name: 'Second edit' } })
  expect((sent[1] as { set: Record<string, unknown> }).set).not.toHaveProperty('prompt')
})

it('shows every value the fresh read gave, so nothing old can go out with the new revision', async () => {
  const { holds, rename, sent } = mountEdit()
  await rename('First edit')
  const etag = `sha256:${'c'.repeat(64)}`
  holds(
    freshRow({ description: 'New description', model: 'new-model', notify: 'always', catchup_min: 45 }),
    'NEW WORDS',
  )
  await backToForm()
  expect((await promptBox()).value).toBe('NEW WORDS')
  expect((screen.getByLabelText('Description') as HTMLTextAreaElement).value).toBe('New description')
  await rename('Second edit')
  expect(sent[1]).toEqual({ op: 'update', id: 'daily-digest', base_etag: etag, set: { name: 'Second edit' } })
})

it('locks a prompt that comes back cut, so its missing end is never saved away', async () => {
  const { client, rename } = mountEdit()
  await rename('First edit')
  vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue({
    detail: { ...detailOf(freshRow(), 'THE FIRST PART'), prompt_truncated: true },
    report: null,
  })
  await backToForm()
  const box = await promptBox()
  expect(box.value).toBe('THE FIRST PART')
  expect(box.disabled).toBe(true)
})

it('two taps on Back to the form are one read: no late answer wipes what the owner typed since', async () => {
  const { client, rename } = mountEdit()
  await rename('First edit')
  const answers: Array<() => void> = []
  vi.spyOn(client.schedules, 'getSchedule').mockImplementation(
    () => new Promise((r) => answers.push(() => r({ detail: detailOf(freshRow(), 'NEW WORDS'), report: null }))),
  )
  await backToForm()
  await backToForm()
  expect(answers).toHaveLength(1)
  answers[0]?.()
  expect((await promptBox()).value).toBe('NEW WORDS')
})

it('keeps the old revision when the fresh read fails, so the Mac can refuse the second Save', async () => {
  const { client, rename, sent } = mountEdit()
  await rename('First edit')
  vi.spyOn(client.schedules, 'getSchedule').mockRejectedValue(new Error('offline'))
  await backToForm()
  expect((await promptBox()).value).toBe('OLD WORDS')
  await rename('Second edit')
  expect(sent[1]).toMatchObject({ base_etag: `sha256:${'a'.repeat(64)}` })
})
