// The fact under a card's title: the amount of a payment, a question's own words, a recipient in full.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BellButton } from '../../src/features/bell/BellButton.tsx'
import { buildBell } from '../../src/features/bell/lines.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { card, NOW, world } from './world.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
})
afterEach(cleanup)

const factOf = (over: Record<string, unknown>) =>
  buildBell(world([card(over)]).store.getState(), { nowMs: NOW, localSnoozed: new Map() }).lines[0]?.fact

const field = (key: string, label: string, value: string) => ({
  key,
  label,
  value,
  editable: false,
  multiline: false,
})
const purchase = (primary_label: string, fields: ReturnType<typeof field>[] = []) => ({
  kind: 'purchase',
  primary_label,
  fields,
  summary: 'Four nights',
  destination: [{ label: 'Shop', value: 'Casa do Largo' }],
})

describe('a payment', () => {
  it.each([
    ['its button', purchase('Pay €612.00'), 'Pay €612.00'],
    ['its total', purchase('Buy', [field('total', 'Total', '$40')]), 'Total $40'],
    ['neither: as before', purchase('Buy', [field('nights', 'Nights', '4')]), 'Four nights'],
  ])('shows %s', (_n, over, want) => {
    expect(factOf(over)).toBe(want)
  })
})

it('every value with money on the card is in the line', () => {
  let seed = 7
  const pick = <T,>(list: readonly T[]) => {
    seed = (seed * 48_271) % 2_147_483_647
    return list[seed % list.length] as T
  }
  const keys = ['total', 'amount', 'subtotal', 'x', 'nights', 'note']
  const labels = ['Total', 'Subtotal', 'Sub-total (net)', 'Unit', 'Room', 'VAT', 'Extra', 'Today', 'Gesamt', '']
  const values = ['$5', '€900', '612 ₹', '￥7', '＄8', '£ six', '¥٦', 'A$612', '$5', '4', 'two', 'now']
  const buttons = ['Pay $5', 'Pay €900', 'Buy', 'Buy 2 SSD', 'Pay A$612']
  const base = world().store.getState()
  for (let run = 0; run < 400; run++) {
    const fields = Array.from({ length: pick([0, 1, 2, 3, 4]) }, () => field(pick(keys), pick(labels), pick(values)))
    const button = pick(buttons)
    const state = { ...base, cards: [card(purchase(button, fields))] }
    const fact = buildBell(state, { nowMs: NOW, localSnoozed: new Map() }).lines[0]?.fact
    for (const f of fields.filter((f) => /\p{Sc}/u.test(f.value)))
      expect(fact, JSON.stringify({ button, fields })).toContain(f.value)
  }
})

it('a thread’s name shows its hidden characters, in the title and beside the line', () => {
  const client = world()
  client.store.setState((s) => ({
    ...s,
    threads: s.threads.map((t) => ({ ...t, name: t.id === 'bills' || t.id === 'general' ? `A\u202Eb` : t.name })),
    presence: { ...s.presence, main: 'signin' } as typeof s.presence,
  }))
  const lines = buildBell(client.store.getState(), { nowMs: NOW, localSnoozed: new Map() }).lines
  const shown = 'A⟦U+202E⟧b'
  expect(lines.map((l) => [l.kind, l.threadName])).toEqual([
    ['main', shown],
    ['thread', shown],
  ])
  expect(lines[1]?.title).toBe(`${shown} is waiting for you`)
})

it('a recipient is never cut', async () => {
  const user = userEvent.setup()
  const value = 'a.very.long.address.for.the.venue@example.com'
  render(
    <ClientProvider client={world([card({ destination: [{ label: 'To', value }] })])}>
      <MemoryRouter>
        <BellButton count={2} />
      </MemoryRouter>
    </ClientProvider>,
  )
  await user.click(screen.getByRole('button', { name: 'Waiting for you, 2' }))
  expect(screen.getByText(`To ${value}`).className).not.toMatch(/clamp|truncate/)
})

it('an amount is never cut', () => {
  const lines = (over: Record<string, unknown>) =>
    buildBell(world([card(over)]).store.getState(), { nowMs: NOW, localSnoozed: new Map() }).lines
  const long = `$612 ${'for the room and the taxes '.repeat(6)}`.trim()
  expect(lines(purchase('Buy', [field('total', 'Total', long)]))[0]).toMatchObject({
    fact: `Total ${long}`,
    whole: true,
  })
  expect(lines(purchase('Buy'))[0]?.whole).toBeUndefined()
})
