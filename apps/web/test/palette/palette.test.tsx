// The palette: items and their shortcut labels come from the keymap table; it only OPENS a Needs-you card and never answers one.
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

function SearchProbe() {
  return <div data-testid="search">{useLocation().search}</div>
}

afterEach(() => {
  fireEvent.keyUp(window, { key: 'Enter' }) // a run by key leaves Enter swallowed until it comes up
  act(() => usePalette.getState().close())
  cleanup()
})

const entry = (id: string) => {
  const e = DEFAULT_KEYMAP.find((x) => x.id === id)
  if (!e) throw new Error(id)
  return e
}
const open = (mode: 'palette' = 'palette') => act(() => usePalette.getState().open(mode))
const input = () => screen.getByRole('combobox')
const loc = () => screen.getByTestId('location').textContent
const search = () => screen.getByTestId('search').textContent

function mount(over: { phone?: boolean; macApp?: boolean } = {}) {
  const card = makeCard({ title: 'Reply to the venue' })
  const client = setup({ cards: [card] })
  const resolve = vi.spyOn(client, 'resolveCard')
  const send = vi.spyOn(client, 'sendMessage')
  renderWith(
    <>
      <Palette mac phone={over.phone ?? false} macApp={over.macApp ?? false} />
      <SearchProbe />
    </>,
    client,
    '/',
  )
  return { client, card, resolve, send }
}

describe('doing things', () => {
  it('a thread name then Enter opens that thread', () => {
    const { client } = mount()
    open()
    const t = client.store.getState().threads.find((x) => !x.archived)
    fireEvent.change(input(), { target: { value: (t?.name ?? '').slice(0, 4) } })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(loc()).toBe(`/t/${t?.id}`)
    expect(screen.queryByRole('combobox')).toBeNull()
  })
  it('text that matches nothing offers to search messages, in the existing search screen', () => {
    mount()
    open()
    fireEvent.change(input(), { target: { value: 'zzqq' } })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(loc()).toBe('/search')
    expect(search()).toBe('?q=zzqq')
  })
  it('arrows move the highlight (aria-activedescendant) and Enter runs it', () => {
    mount()
    open()
    fireEvent.change(input(), { target: { value: 'settings' } })
    const first = screen.getAllByRole('option')[0] as HTMLElement
    expect(input().getAttribute('aria-activedescendant')).toBe(first.id)
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'ArrowUp' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(loc()).toBe('/settings')
  })
})

describe('Needs you: open, never answer', () => {
  it('the top-card item opens the card and sends nothing', () => {
    const { card, resolve, send } = mount()
    open()
    fireEvent.change(input(), { target: { value: entry('topCard').label } })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(loc()).toBe(`/card/${card.id}`)
    expect(resolve).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})
