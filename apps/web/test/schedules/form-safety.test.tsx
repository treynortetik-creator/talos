import type { CardT, ScheduleChangeT, ScheduleDetailT, ScheduleT } from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProposalSheet } from '../../src/features/schedules/Proposal.tsx'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { wallInstant } from '../../src/features/schedules/zones.ts'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { SlowPatch } from '../../src/lib/socketSchedules.ts'
import { cards, snapshots } from './captured.ts'
import { job } from './variants.ts'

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
})

const NY = 'America/New_York'

describe('the clock rules', () => {
  it('reads a wall time as Chronos does: the first of a repeated hour, the first minute after a skipped one', () => {
    const iso = (d: string, t: string, tz = NY) => new Date(wallInstant(d, t, tz) ?? Number.NaN).toISOString()
    expect(iso('2026-10-28', '15:00')).toBe('2026-10-28T19:00:00.000Z')
    expect(iso('2026-11-01', '01:30')).toBe('2026-11-01T05:30:00.000Z')
    expect(iso('2027-03-14', '02:30')).toBe('2027-03-14T07:00:00.000Z')
  })
})

describe('schedule proposal revisions', () => {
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
})
