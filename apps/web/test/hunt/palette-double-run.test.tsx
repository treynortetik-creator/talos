// @vitest-environment jsdom
import type { SessionInventoryT } from '@talos-app/protocol'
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
const LIST: SessionInventoryT = {
  commands: [
    { name: 'compact', description: 'c', source: 'builtin', route: 'control' },
    { name: 'standup', description: 'Write the standup', source: 'user', route: 'message' },
  ],
  models: [],
  efforts: [],
  mcp_servers: [],
  plugins: [],
  at: new Date().toISOString(),
}

it('two quick clicks on a skill row in the palette send the owner’s message once', async () => {
  const client = setup({})
  const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
  getSessionController(client).start()
  const real = client.sendMessage.bind(client)
  const sendSpy = vi.spyOn(client, 'sendMessage').mockImplementation(async (m) => {
    await wait(50)
    return real(m)
  })
  renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
  await act(async () => wait())
  await act(async () => client.emit('session.inventory', { inventory: LIST }))
  await act(async () => usePalette.getState().open('palette'))
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '/stand' } })
  const row = screen.getByRole('option', { name: /\/standup/ })
  fireEvent.click(row)
  fireEvent.click(row)
  // timing-ok: a negative window, the second click must not send again
  await act(async () => wait(150))
  expect(sendSpy).toHaveBeenCalledTimes(1) // fails: 2
})

it('two separate Enter presses while the first is still sending run /compact once', async () => {
  const client = setup({})
  const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
  getSessionController(client).start()
  renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
  await act(async () => wait())
  await act(async () => client.emit('session.inventory', { inventory: LIST }))
  await act(async () => usePalette.getState().open('palette'))
  const box = screen.getByRole('combobox')
  fireEvent.change(box, { target: { value: '/compact' } })
  fireEvent.keyDown(box, { key: 'Enter' })
  fireEvent.keyUp(window, { key: 'Enter' })
  fireEvent.keyDown(box, { key: 'Enter' })
  await act(async () => wait())
  expect(client.sent.filter((f) => f.type === 'session.control')).toHaveLength(1) // fails: 2
})
