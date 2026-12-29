// The fact under a card's title: the amount of a payment, a question's own words, a recipient in full.
import { beforeEach, expect, it } from 'vitest'
import { buildBell } from '../../src/features/bell/lines.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { card, NOW, world } from './world.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
})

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
