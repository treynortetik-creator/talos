import type { ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { type FakeSchedulesClient, seedSchedules } from '../../src/lib/fakeSchedules.ts'
import { job } from './variants.ts'

// A bare `Bash` in Allowed tools: the reason has to show on that field and the field gets the focus (#1781).
describe('form bare bash', () => {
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
  })
})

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
    it('sends the description the owner typed in the proposal, capped at what the app edits', async () => {
      const calls = mount()
      await userEvent.type(screen.getByLabelText('Name'), 'Weekly digest')
      const d = screen.getByLabelText('Description') as HTMLTextAreaElement
      expect(d.maxLength).toBe(300)
      await userEvent.type(d, 'Summarise the week for Friday.')
      await userEvent.type(screen.getByLabelText('What to do'), 'Summarise the week.')
      await userEvent.click(screen.getByRole('button', { name: /Review|Propose|Ask|Send|Save|Create/ }))
      await waitFor(() => expect(calls).toHaveLength(1))
      expect(calls[0]).toMatchObject({ op: 'create', draft: { description: 'Summarise the week for Friday.' } })
    })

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

// #1752: at phone width a Save with missing fields shows nothing in view. The first invalid field gets focus and is scrolled
// to, and an unset Once date looks empty rather than showing a grey date that reads as chosen.
describe('form first error', () => {
  const realWidth = window.innerWidth
  const realHeight = window.innerHeight

  beforeEach(() => {
    Object.assign(window, { innerWidth: 393, innerHeight: 852 })
  })
  afterEach(() => {
    cleanup()
    Object.assign(window, { innerWidth: realWidth, innerHeight: realHeight })
  })

  function renderForm() {
    const client = createFakeClient()
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
  }

  describe('ScheduleForm at phone width', () => {
    it('focuses and scrolls to the first invalid field after a failed Save', async () => {
      const scroll = vi.fn()
      Element.prototype.scrollIntoView = scroll
      renderForm()
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      const name = screen.getByLabelText('Name')
      expect(name.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(name)
      expect(scroll).toHaveBeenCalled()
      // fixing the first field moves focus to the next one on the next failed Save
      await userEvent.type(name, 'Nightly')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(document.activeElement).toBe(screen.getByLabelText('What to do'))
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
})

// #861: an edit that switches to "Days of the month" with a day outside 1 to 31 must be refused, not saved as a rename
// that silently drops the recurrence.
describe('form monthday invalid', () => {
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
})

// #1243: text typed while a Save is still pending must not vanish behind "Saved.": the fields lock until the answer lands.
describe('form pending edit', () => {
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
})

// Save in the schedule form: on a current Mac the owner's own Save applies at once and no card exists at all (nothing to approve,
// nothing that could flash an Approve button): "Sending your change…", then "Saved.". An older Mac still draws the card, and then
// the old sentence is the true one. The delete, adopt and Turn on sheets never ask for the direct save.
describe('form save', () => {
  afterEach(cleanup)

  async function fillAndSave(savesInForm: boolean, hold?: Promise<void>) {
    const client = createFakeClient()
    client.schedules.setSavesInForm(savesInForm)
    const real = client.schedules.proposeScheduleChange.bind(client.schedules)
    const propose = vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (c, t, o) => {
      await hold
      return real(c, t, o)
    })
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
    await waitFor(() => expect(propose).toHaveBeenCalledTimes(1))
    return { client, propose }
  }

  describe('Save in the schedule form', () => {
    it('asks for the direct save; on a current Mac it says Sending your change, then Saved, and no card is ever made', async () => {
      let release: () => void = () => {}
      const { client, propose } = await fillAndSave(true, new Promise<void>((r) => (release = r)))
      expect(propose.mock.calls[0]?.[2]).toEqual({ formSave: true })
      expect((await screen.findByText('Sending your change…')).getAttribute('role')).toBe('status')
      expect(client.store.getState().cards.filter((c) => c.kind === 'schedule')).toHaveLength(0)
      release()
      expect((await screen.findByTestId('saved-line')).textContent).toBe('Saved.')
      expect(screen.queryByText('Sending your change…')).toBeNull()
      expect(screen.queryByText(/Nothing is written until you approve/)).toBeNull()
      expect(screen.queryByRole('button', { name: 'Save change' })).toBeNull()
      expect(client.store.getState().cards.filter((c) => c.kind === 'schedule')).toHaveLength(0)
      expect(client.sent.find((f) => f.type === 'schedule.patch')).toMatchObject({ form_save: true })
    })

    it('on an older Mac the card still waits for a tap, and the screen says so', async () => {
      const { client } = await fillAndSave(false)
      await waitFor(() => expect(client.store.getState().cards.at(-1)?.state).toBe('pending'))
      expect(await screen.findByText(/Nothing is written until you approve/)).toBeTruthy()
      expect(screen.queryByTestId('saved-line')).toBeNull()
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

  async function rename() {
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Weekly tidy')
    await userEvent.click(submitButton())
  }

  describe('ScheduleForm edit keeps the tools it was opened with', () => {
    it.each([
      ['a pattern with ~ and **', ['Read(~/notes/**)']],
      ['a Bash prefix with ~ and :*', ['Bash(python3 ~/x.py:*)']],
      ['an empty list (Chronos reads it as the default list)', [] as string[]],
    ])('a rename goes through with %s', async (_label, tools) => {
      const calls = mountEdit(tools)
      await rename()
      await waitFor(() => expect(calls).toHaveLength(1))
      expect(calls[0]).toMatchObject({ op: 'update', id: 'weekly-cleanup', set: { name: 'Weekly tidy' } })
      expect(JSON.stringify(calls[0])).not.toContain('allowed_tools')
    })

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

// Three small schedules findings from the bug hunt (docs/audits/2026-11-10-bughunt-web.md, "smaller notes"): a heartbeat run
// with a date-only key shown as a clock time, fix steps found in any number before a ". ", and a catch-up check that kept a
// hand-written job from being renamed.
describe('ride alongs', () => {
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
})
