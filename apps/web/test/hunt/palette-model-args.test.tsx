// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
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

async function mount() {
  const client = setup({})
  const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
  getSessionController(client).start()
  renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
  await act(async () => wait())
  await act(async () => usePalette.getState().open('palette'))
  return { client, ctl: getSessionController(client) }
}

it('the palette can switch the model: "/model <a listed model>" then Enter sends the control', async () => {
  const { client, ctl } = await mount()
  expect(ctl.store.getState().modOnline).toBe(true)
  const model = ctl.allowedModels()[0]
  fireEvent.change(screen.getByRole('combobox'), { target: { value: `/model ${model}` } })
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
  await act(async () => wait())
  expect(client.sent.filter((f) => f.type === 'session.control')).toHaveLength(1) // fails: 0, went to /search
})

it('picking the listed /model row (badge: Runs here) does not dead-end on "Pick a model."', async () => {
  await mount()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '/model' } })
  fireEvent.click(screen.getByRole('option', { name: /^\/model/ }))
  await waitFor(() => expect(screen.queryByText('Sending…')).toBeNull())
  // the box now waits for the argument; the hint says what to type (the composer shows the same words)
  expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('/model ')
})
