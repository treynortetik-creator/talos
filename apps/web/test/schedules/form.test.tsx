import type { ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { type FakeSchedulesClient, seedSchedules } from '../../src/lib/fakeSchedules.ts'
import { job } from './variants.ts'

// The schedule form gets the description field the data model already carried (U3), and its "Read-only" permission now
// says what it does (M14); the pause switch announces what on means (M13); "Tell me" says what it governs (M12).
describe('form description', () => {
  afterEach(cleanup)

  function mount() {
    const client = createFakeClient()
    const calls: ScheduleChangeT[] = []
    vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
      calls.push(change)
      return { clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1' }
    })
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    return calls
  }

  describe('ScheduleForm', () => {
    it('M14: Read-only is now "Only the tools I list", needs a real tool name, and warns that Bash or Edit can change things', async () => {
      const calls = mount()
      expect(screen.queryByText('Read-only')).toBeNull()
      await userEvent.type(screen.getByLabelText('Name'), 'Tools')
      await userEvent.type(screen.getByLabelText('What to do'), 'Look around.')
      await userEvent.click(screen.getByRole('radio', { name: 'Only the tools I list' }))
      expect(screen.getByLabelText('Allowed tools').closest('div')?.textContent).toMatch(
        /Bash or Edit can change things/,
      )
      await userEvent.click(screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ }))
      expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(
        /List at least one tool/,
      )
      await userEvent.type(screen.getByLabelText('Allowed tools'), 'rm -rf "/"')
      await userEvent.click(screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ }))
      expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(/starts with a letter/)
      expect(calls).toHaveLength(0)
    })
  })
})

// Job memory on the schedule form: a checkbox, off by default, on create and on edit. It goes in the proposal only when it is
// on (create) or when the owner changed it (edit), like every other field; the scheduler never sees it.
describe('form memory', () => {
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
})

// Editing a job that is already on the Mac must not re-judge a tool list the owner did not touch (review finding):
// Chronos accepts Read(~/notes/**) and an empty list on a restricted job, so a rename has to get through.
describe('form tools edit', () => {
  afterEach(cleanup)

  function mountEdit(tools: string[]) {
    const schedule: ScheduleT = job({
      id: 'weekly-cleanup',
      name: 'Weekly cleanup',
      runner: 'headless',
      permissions: 'restricted',
      allowed_tools: tools,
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

  const submitButton = () => screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ })

  describe('ScheduleForm edit keeps the tools it was opened with', () => {
    it('a list the owner edits is still checked, by the rule Chronos uses', async () => {
      const calls = mountEdit(['Read'])
      const box = screen.getByLabelText('Allowed tools')
      await userEvent.clear(box)
      await userEvent.type(box, 'rm -rf "/"')
      await userEvent.click(submitButton())
      expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(/starts with a letter/)
      expect(calls).toHaveLength(0)
    })
  })
})

// #2166: Save a job, an agent changes its prompt while "Saved." is on screen, Back to the form, change only the name, Save.
describe('schedule second edit', () => {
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
})
