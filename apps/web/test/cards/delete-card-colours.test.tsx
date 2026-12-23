// #2376 (TL25): on a delete-a-job card the colours say what happens. Delete job is the red button, Keep the job is a plain
// outlined one, and neither moves. Every other card keeps its look. The cards are the ones the bridge draws.
import type { ScheduleChangeT, ScheduleT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { buttonVariants } from '../../src/ui/button.tsx'
import { renderWith, setup } from './helpers.tsx'

const classes = (name: string) => screen.getByRole('button', { name }).className.split(/\s+/)
const look = (variant: 'primary' | 'outline' | 'danger') => buttonVariants({ variant }).split(/\s+/)

async function showScheduleCard(change: (job: ScheduleT) => ScheduleChangeT) {
  const client = setup()
  const snapshot = await client.schedules.listSchedules()
  const job = snapshot.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
  await client.schedules.proposeScheduleChange(change(job), 'general')
  const card = client.store.getState().cards.at(-1)
  if (!card) throw new Error('no card was drawn')
  renderWith(<CardView card={card} threadName="General" />, client)
}

describe('the colours of a delete-a-job card', () => {
  const remove = (job: ScheduleT): ScheduleChangeT => ({ op: 'delete', id: job.id, base_etag: job.etag })

  it('Delete job is the red button, not the bronze main one', async () => {
    await showScheduleCard(remove)
    const del = classes('Delete job')
    expect(del).toEqual(expect.arrayContaining([...look('danger'), 'border', 'border-danger']))
    expect(del).not.toContain('bg-accent')
  })
})

describe('on a phone a delete-a-job card looks like every other card (the owner wants no red Delete button there)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('one plain Allow, not red', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }))
    await showScheduleCard((job) => ({ op: 'delete', id: job.id, base_etag: job.etag }))
    const allow = screen.getAllByRole('button').filter((b) => b.textContent === 'Allow')
    expect(allow).toHaveLength(1)
    // the phone's buttons have their own size, so only the colours are compared
    expect(allow[0]?.className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-accent', 'text-on-accent']))
    expect(allow[0]?.className).not.toContain('danger')
  })
})
