// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getSessionController } from '../../src/features/session/store.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  fireEvent.keyUp(window, { key: 'Enter' })
  act(() => usePalette.getState().close())
  cleanup()
  vi.restoreAllMocks()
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

it('a mouse pick of /model fills the box, keeps focus in it, shows the hint, and typing continues', async () => {
  const { client, ctl } = await mount()
  const user = userEvent.setup()
  const box = screen.getByRole('combobox') as HTMLInputElement
  await user.type(box, '/model')
  await user.click(screen.getByRole('option', { name: /^\/model/ }))
  await waitFor(() => expect(box.value).toBe('/model '))
  expect(document.activeElement).toBe(box)
  expect(screen.getByRole('status').textContent).toMatch(/Pick a model/) // the composer's own words
  await user.keyboard('opus')
  expect(box.value).toBe('/model opus')
  expect(ctl).toBeDefined()
  expect(client.sent.filter((f) => f.type === 'session.control')).toHaveLength(0)
})
