import type { CardT, ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextFire } from '../../src/features/schedules/clocks.ts'
import { ProposalSheet } from '../../src/features/schedules/Proposal.tsx'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { wallInstant } from '../../src/features/schedules/zones.ts'
import { ClientProvider, NotSentError, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { SlowPatch } from '../../src/lib/socketSchedules.ts'
import { cards, snapshots } from './captured.ts'
import { health, job, snap } from './variants.ts'

// The schedule form's Save is safe to press again and cannot overwrite an edit made elsewhere:
//  - an update carries the revision the form was OPENED on, never the live row (another tab or an approved agent card may have
//    changed the job meanwhile: the Mac then refuses in words and the typed values stay);
//  - a create keeps its first id for the life of the form, so a second press after a lost answer can never make "name-2";
//  - a slow or lost answer ends in words (check Schedules before saving again), and two quick taps send one frame.
describe('form save safety', () => {
  afterEach(cleanup)

  const row = (over: Partial<ScheduleT> = {}): ScheduleT =>
    job({ id: 'daily-digest', name: 'Daily digest', editable: true, read_only_reason: null, ...over })
  const detailOf = (schedule: ScheduleT): ScheduleDetailT => ({
    schedule,
    prompt: 'Summarise.',
    prompt_truncated: false,
    guard: null,
    next_runs: [],
    runs: [],
  })

  describe('an update carries the revision the form was opened on', () => {
    it('a job changed elsewhere while the form is open: Save is refused in words, nothing is written, the typed values stay', async () => {
      const client = createFakeClient()
      const opened = row()
      const seen: ScheduleChangeT[] = []
      // the Mac refuses a revision that is no longer the job's (here: any base_etag that is not the one it holds now)
      const NOW_ETAG = `sha256:${'b'.repeat(64)}`
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
        seen.push(change)
        if (change.op === 'update' && change.base_etag !== NOW_ETAG)
          throw new TalosClientError('schedule_conflict', 'The job changed on your Mac. Reload it and try again.')
        return { clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1', saved: true }
      })
      const ui = (s: ScheduleT) => (
        <ClientProvider client={client}>
          <MemoryRouter>
            <ScheduleForm mode="edit" schedule={s} detail={detailOf(s)} onCancel={() => {}} onDone={() => {}} />
          </MemoryRouter>
        </ClientProvider>
      )
      const view = render(ui(opened))
      // another tab or an approved agent card changes the job: the live row now has a new revision
      view.rerender(ui({ ...opened, etag: NOW_ETAG }))
      const name = screen.getByLabelText('Name')
      await userEvent.clear(name)
      await userEvent.type(name, 'Morning digest')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/changed on your Mac/)
      // it sent the revision the form opened on, not the live one
      expect(seen[0]).toMatchObject({ op: 'update', base_etag: opened.etag })
      // and the owner's typed words are still there
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Morning digest')
      expect(screen.queryByTestId('saved-line')).toBeNull()
    })
  })

  describe('a create keeps its first id, so pressing Save again cannot make a second job', () => {
    function mountCreate() {
      const client = createFakeClient()
      const calls: ScheduleChangeT[] = []
      const answers: Array<() => Promise<{ clientRef: string; saved?: true }>> = []
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
        calls.push(change)
        const next = answers.shift()
        return next ? next() : { clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1', saved: true }
      })
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <ScheduleForm mode="create" />
          </MemoryRouter>
        </ClientProvider>,
      )
      return { client, calls, answers }
    }
    const type = async (name = 'Weekly digest') => {
      await userEvent.clear(screen.getByLabelText('Name'))
      await userEvent.type(screen.getByLabelText('Name'), name)
      if (!(screen.getByLabelText('What to do') as HTMLTextAreaElement).value)
        await userEvent.type(screen.getByLabelText('What to do'), 'Summarise the week.')
    }
    const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }))
    const idOf = (c: ScheduleChangeT | undefined) => (c?.op === 'create' ? c.draft.id : undefined)

    it('ack lost, then retry: the slow answer ends in words, and the second press sends the SAME id although the list now has the job', async () => {
      const { client, calls, answers } = mountCreate()
      answers.push(async () => {
        throw new SlowPatch('01JAAAAAAAAAAAAAAAAAAAAAA2')
      })
      await type()
      await save()
      const words = await screen.findByTestId('slow-save')
      expect(words.textContent).toMatch(/may or may not be saved/)
      expect(words.textContent).toMatch(/Check Schedules before you save again/)
      // the first write did land: the refreshed list now holds the job under the first id
      const first = idOf(calls[0]) as string
      const snap = client.store.getState().schedules.snapshot
      client.store.setState((s) => ({
        schedules: {
          ...s.schedules,
          snapshot: snap && { ...snap, schedules: [...snap.schedules, row({ id: first, name: 'Weekly digest' })] },
        },
      }))
      await userEvent.click(screen.getByRole('button', { name: 'Back to the form' }))
      await save()
      await waitFor(() => expect(calls).toHaveLength(2))
      expect(idOf(calls[1])).toBe(first)
      expect(first).toBe('weekly-digest') // never weekly-digest-2
    })

    it('a socket that drops before anything is sent says so in words, keeps the form, and the retry uses the same id', async () => {
      const { calls, answers } = mountCreate()
      answers.push(async () => {
        throw new NotSentError('internal', "You're offline.")
      })
      await type()
      await save()
      expect((await screen.findByRole('alert')).textContent).toBe("You're offline.")
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Weekly digest')
      await save()
      await waitFor(() => expect(calls).toHaveLength(2))
      expect(idOf(calls[1])).toBe(idOf(calls[0]))
    })

    it('a create that finds the job already there (the first Save went through) is refused in plain words, and no second job is asked for', async () => {
      const { calls, answers } = mountCreate()
      answers.push(async () => {
        throw new TalosClientError('schedule_conflict', 'schedule_conflict: id: already exists')
      })
      await type()
      await save()
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toMatch(/already there/)
      expect(alert.textContent).toMatch(/check Schedules before you save again/)
      expect(calls).toHaveLength(1)
    })

    it('a new name is a new job: it gets its own id', async () => {
      const { calls, answers } = mountCreate()
      answers.push(async () => {
        throw new NotSentError('internal', "You're offline.")
      })
      await type('Weekly digest')
      await save()
      await screen.findByRole('alert')
      await type('Monthly report')
      await save()
      await waitFor(() => expect(calls).toHaveLength(2))
      expect(idOf(calls[0])).toBe('weekly-digest')
      expect(idOf(calls[1])).toBe('monthly-report')
    })

    it('two quick taps send one frame', async () => {
      const { calls, answers } = mountCreate()
      let release: () => void = () => {}
      answers.push(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1', saved: true })
          }),
      )
      await type()
      const button = screen.getByRole('button', { name: 'Save' })
      button.click()
      button.click()
      await waitFor(() => expect(calls).toHaveLength(1))
      release()
      await screen.findByTestId('saved-line')
      expect(calls).toHaveLength(1)
    })
  })

  describe('the form shows and saves from the same read of the job', () => {
    it('the detail is at revision A and the list row at B: the form shows the detail, Save sends A, is refused, and the typed values stay', async () => {
      const client = createFakeClient()
      const A = `sha256:${'a'.repeat(64)}`
      const B = `sha256:${'b'.repeat(64)}`
      const detailRow = row({ etag: A, name: 'Daily digest' })
      const listRow = row({ etag: B, name: 'Renamed elsewhere' })
      const seen: ScheduleChangeT[] = []
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
        seen.push(change)
        throw new TalosClientError('schedule_conflict', 'base_etag is not the revision the card shows; re-read the job')
      })
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <ScheduleForm
              mode="edit"
              schedule={listRow}
              detail={detailOf(detailRow)}
              onCancel={() => {}}
              onDone={() => {}}
            />
          </MemoryRouter>
        </ClientProvider>,
      )
      // what the owner sees is what the detail read gave (revision A), not the newer list row
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Daily digest')
      const prompt = screen.getByLabelText('What to do')
      await userEvent.clear(prompt)
      await userEvent.type(prompt, 'My new words')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/changed on your Mac/)
      expect(seen[0]).toMatchObject({ op: 'update', id: 'daily-digest', base_etag: A })
      expect((screen.getByLabelText('What to do') as HTMLTextAreaElement).value).toBe('My new words')
    })
  })

  describe('a second edit after Back to the form', () => {
    it('sends the revision the first Save produced, not the one the form opened on', async () => {
      const client = createFakeClient()
      const opened = row()
      const NEW_ETAG = `sha256:${'c'.repeat(64)}`
      const seen: ScheduleChangeT[] = []
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
        seen.push(change)
        if (change.op === 'update' && change.base_etag !== (seen.length === 1 ? opened.etag : NEW_ETAG))
          throw new TalosClientError('schedule_conflict', 'The job changed on your computer. Reload it and try again.')
        return { clientRef: '01JAAAAAAAAAAAAAAAAAAAAAA1', saved: true }
      })
      const after = { ...opened, name: 'First edit', etag: NEW_ETAG }
      vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue({ detail: detailOf(after), report: null })
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <ScheduleForm
              mode="edit"
              schedule={opened}
              detail={detailOf(opened)}
              onCancel={() => {}}
              onDone={() => {}}
            />
          </MemoryRouter>
        </ClientProvider>,
      )
      const name = screen.getByLabelText('Name')
      await userEvent.clear(name)
      await userEvent.type(name, 'First edit')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByTestId('saved-line')
      await userEvent.click(screen.getByRole('button', { name: 'Back to the form' }))
      const again = await screen.findByLabelText('Name')
      await userEvent.clear(again)
      await userEvent.type(again, 'Second edit')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByTestId('saved-line')
      expect(seen[1]).toMatchObject({ op: 'update', base_etag: NEW_ETAG })
    })
  })
})

// The owner travels to Chicago with the phone; the Mac stays at home in New York, and Settings says New York (its zone).
// A time typed in the form is read in the Mac's zone. Does any screen say so? Zones here come from the list in
// scripts/denylist.generic.txt.
describe('form zone', () => {
  const was = process.env.TZ
  beforeAll(() => {
    process.env.TZ = 'America/Chicago' // the phone's zone
  })
  afterAll(() => {
    if (was === undefined) delete process.env.TZ
    else process.env.TZ = was
  })
  afterEach(cleanup)
  function clientAt(tz: string, jobs: ReturnType<typeof job>[] = []) {
    const client = createFakeClient()
    client.schedules.setSavesInForm(true)
    client.store.setState((s) => ({
      ...(s.config ? { config: { ...s.config, timezone: tz } } : {}),
      schedules: {
        ...s.schedules,
        snapshot: snap({ schedules: jobs, health: health({ tz }) }),
        status: 'ready',
        details: {},
      },
    }))
    return client
  }

  const NY = 'America/New_York'
  const WED = Date.parse('2026-10-28T16:00:00Z') // Wed noon in New York: the clock every web test starts at (test/setup-clock.ts)
  const note = () => screen.queryByTestId('clock-note')?.textContent ?? null

  function openForm(tz: string) {
    const client = clientAt(tz)
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    return client
  }

  describe('the form gives the time on both clocks', () => {
    it('"Once, 3:00 PM": beside the time field, and again on "Saved."', async () => {
      openForm(NY)
      await userEvent.type(screen.getByLabelText('Name'), 'Check out')
      await userEvent.type(screen.getByLabelText('What to do'), 'Tell me to check out.')
      await userEvent.click(screen.getByLabelText('Once'))
      expect(note()).toBeNull() // no date yet, so no run whose offsets could be compared
      fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-12-01' } })
      fireEvent.change(screen.getByLabelText('Time'), { target: { value: '15:00' } })
      const words = '3:00 PM New York time, 2:00 PM where you are'
      expect(note()).toBe(words)
      const described = screen.getByLabelText('Time').getAttribute('aria-describedby') ?? ''
      expect(document.getElementById(described)?.textContent).toBe(words)
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect((await screen.findByTestId('saved-line')).textContent).toBe('Saved.')
      expect(note()).toBe(words)
    })

    it('an edit that leaves the schedule alone names the times the job really has; one that clears its date claims none', () => {
      const client = clientAt(NY)
      const open = (when: ReturnType<typeof job>['when']) => {
        const schedule = job({ id: 'out', name: 'Check out', when })
        const detail = { schedule, prompt: 'x', prompt_truncated: false, guard: null, next_runs: [], runs: [] }
        render(
          <ClientProvider client={client}>
            <MemoryRouter>
              <ScheduleForm mode="edit" schedule={schedule} detail={detail} onCancel={() => {}} onDone={() => {}} />
            </MemoryRouter>
          </ClientProvider>,
        )
      }
      open({ type: 'times', days: 'daily', times: ['09:45', '14:45'] })
      expect(note()).toBe('2:45 PM New York time, 1:45 PM where you are')
      cleanup()
      open({ type: 'once', at: '2026-12-01T15:00' })
      expect(note()).toBe('3:00 PM New York time, 2:00 PM where you are')
      fireEvent.change(screen.getByLabelText('Date'), { target: { value: '' } })
      expect(note()).toBeNull()
    })
  })

  describe('the clock rules', () => {
    it('reads a wall time as Chronos does: the first of a repeated hour, the first minute after a skipped one', () => {
      const iso = (d: string, t: string, tz = NY) => new Date(wallInstant(d, t, tz) ?? Number.NaN).toISOString()
      expect(iso('2026-10-28', '15:00')).toBe('2026-10-28T19:00:00.000Z')
      expect(iso('2026-11-01', '01:30')).toBe('2026-11-01T05:30:00.000Z')
      expect(iso('2027-03-14', '02:30')).toBe('2027-03-14T07:00:00.000Z')
      // south of the equator the clock goes back in April and forward in September
      expect(iso('2027-04-04', '02:30', 'Pacific/Auckland')).toBe('2027-04-03T13:30:00.000Z')
      expect(iso('2027-09-26', '02:30', 'Pacific/Auckland')).toBe('2027-09-25T14:00:00.000Z')
      expect(wallInstant('', '15:00', NY)).toBeNull()
      expect(wallInstant('2026-12-01', '', NY)).toBeNull()
    })
    it('finds the next run of every kind of schedule on the clock of the Mac', () => {
      const next = (when: Parameters<typeof nextFire>[0]) => {
        const ms = nextFire(when, WED, NY)
        return ms === null ? null : new Date(ms).toISOString()
      }
      expect(next({ type: 'daily', time: '12:30' })).toBe('2026-10-28T16:30:00.000Z')
      expect(next({ type: 'daily', time: '09:00' })).toBe('2026-10-29T13:00:00.000Z')
      expect(next({ type: 'weekdays', time: '09:00' })).toBe('2026-10-29T13:00:00.000Z')
      expect(next({ type: 'days', days: ['sun'], time: '09:00' })).toBe('2026-11-01T14:00:00.000Z')
      expect(next({ type: 'monthdays', days: [31], time: '09:00' })).toBe('2026-10-31T13:00:00.000Z')
      expect(next({ type: 'times', days: ['wed'], times: ['09:45', '14:45'] })).toBe('2026-10-28T18:45:00.000Z')
      expect(next({ type: 'once', at: '2026-12-01T15:00' })).toBe('2026-12-01T20:00:00.000Z')
      expect(next({ type: 'events' })).toBeNull()
      expect(next(null)).toBeNull()
    })
  })
})

// Review S2+S3 (merged): failing tests for bugs found in the Schedules tab, driven by the real-bridge captures.
describe('review s23', () => {
  afterEach(() => cleanup())

  describe('B3: "Review again" after a conflict re-sends the identical stale change', () => {
    // A ProposalSheet (Delete, Turn on, Adopt) captures `change` when it opens. After the bridge fails the card with
    // "The job changed on your Mac ... Nothing was saved", [Review again] proposes the SAME change again, base_etag and
    // all. The bridge refuses a stale base_etag at patch time (capture 11, "schedule_conflict: a stale etag"), so the
    // button can never produce a fresh card. It must re-propose against the job as it is now.
    it('the second proposal is drawn against the current etag, not the one the sheet opened with', async () => {
      const client = createFakeClient()
      const snap = snapshots('02-list-three-jobs')[0]
      if (!snap) throw new Error('capture missing')
      const OLD = snap.schedules[0]?.etag as string
      const id = snap.schedules[0]?.id as string
      client.store.setState((s) => ({ ...s, schedules: { ...s.schedules, snapshot: snap, status: 'ready' } }))
      const calls: ScheduleChangeT[] = []
      const refs = ['01JAAAAAAAAAAAAAAAAAAAAAA1', '01JAAAAAAAAAAAAAAAAAAAAAA2']
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockImplementation(async (change) => {
        calls.push(change)
        return { clientRef: refs[calls.length - 1] as string }
      })
      render(
        <ClientProvider client={client}>
          <ProposalSheet
            title="Delete"
            threadId="general"
            change={{ op: 'delete', id, base_etag: OLD }}
            onClose={() => {}}
          />
        </ClientProvider>,
      )
      await waitFor(() => expect(calls).toHaveLength(1))
      // the Mac changed the job (new etag in the list) and failed the card as the real bridge does (capture 16)
      const NEW = `sha256:${'e'.repeat(64)}`
      const captured = cards('16-apply-conflict')[0] as CardT
      const failed: CardT = {
        ...captured,
        payload: { ...(captured.payload as object), client_ref: refs[0] },
        state: 'failed',
        result: {
          ok: false,
          text: 'The job changed on your Mac after this card was drawn. Nothing was saved. Ask again.',
          at: new Date().toISOString(),
        },
      }
      // the fake Mac holds the new revision too: Review again re-fetches it from there
      client.schedules.setData({
        ...snap,
        schedules: snap.schedules.map((x) => (x.id === id ? { ...x, etag: NEW } : x)),
      })
      act(() => {
        client.store.setState((s) => ({
          ...s,
          cards: [...s.cards, failed],
          schedules: {
            ...s.schedules,
            snapshot: { ...snap, schedules: snap.schedules.map((x) => (x.id === id ? { ...x, etag: NEW } : x)) },
          },
        }))
      })
      await userEvent.click(await screen.findByRole('button', { name: 'Review again' }))
      await waitFor(() => expect(calls).toHaveLength(2))
      const second = calls[1] as Extract<ScheduleChangeT, { op: 'delete' }>
      expect(second.base_etag).toBe(NEW) // FAILS: it is OLD again, so the bridge answers schedule_conflict
    })
  })

  describe('B2 (UI): a slow Mac is not an error while its card still arrives', () => {
    it('keeps watching under the patch id, then shows the late card', async () => {
      const { SlowPatch } = await import('../../src/lib/socketSchedules.ts')
      const client = createFakeClient()
      const snap = snapshots('02-list-three-jobs')[0]
      if (!snap) throw new Error('capture missing')
      client.store.setState((s) => ({ ...s, schedules: { ...s.schedules, snapshot: snap, status: 'ready' } }))
      const ref = '01JAAAAAAAAAAAAAAAAAAAAAA9'
      vi.spyOn(client.schedules, 'proposeScheduleChange').mockRejectedValue(new SlowPatch(ref))
      const id = snap.schedules[0]?.id as string
      render(
        <ClientProvider client={client}>
          <ProposalSheet
            title="Delete"
            threadId="general"
            change={{ op: 'delete', id, base_etag: snap.schedules[0]?.etag as string }}
            onClose={() => {}}
          />
        </ClientProvider>,
      )
      expect(await screen.findByText(/slow to answer/i)).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      const captured = cards('06-patch-delete')[0] as CardT
      act(() => {
        client.store.setState((s) => ({
          ...s,
          cards: [...s.cards, { ...captured, payload: { ...(captured.payload as object), client_ref: ref } }],
        }))
      })
      expect(await screen.findByText(captured.title)).toBeTruthy()
    })
  })
})
