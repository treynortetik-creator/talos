// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getSessionController } from '../../src/features/session/store.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  fireEvent.keyUp(window, { key: 'Enter' })
  act(() => usePalette.getState().close())
  cleanup()
})
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

it('a slash result that lands after the palette was closed does not show up in the next, fresh palette', async () => {
  const client = setup({})
  const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
  const ctl = getSessionController(client)
  ctl.start()
  let answer: (o: { kind: 'ok'; text: string }) => void = () => {}
  vi.spyOn(ctl, 'runPalette').mockImplementation(
    () =>
      new Promise((r) => {
        answer = r
      }),
  )
  renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
  await act(async () => wait())
  await act(async () => usePalette.getState().open('palette'))
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '/compact' } })
  fireEvent.click(screen.getByRole('option', { name: /\/compact/ }))
  await act(async () => usePalette.getState().close())
  await act(async () => usePalette.getState().open('palette'))
  expect(screen.queryByText('Sending…')).toBeNull()
  await act(async () => answer({ kind: 'ok', text: 'Compacted.' }))
  expect(screen.queryByText('Compacted.')).toBeNull() // fails
})
