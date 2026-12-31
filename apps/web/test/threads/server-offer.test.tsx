import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { attachShell } from '../../src/features/native/attach.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { installShell, type Shell } from '../../src/lib/native/shell.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

it('the Mac offers Join while unreachable and clears the offer on the next update', () => {
  const postMessage = vi.fn()
  const navigator = { userAgent: 'Test TalosDesktop/1 TalosFeatures/mac-settings' }
  const scope: Record<string, unknown> = { navigator, webkit: { messageHandlers: { talos: { postMessage } } } }
  scope.top = scope
  const shell = installShell(scope) as Shell
  const client = setup()
  client.setConnection('unreachable')
  const detach = attachShell(shell, client)
  expect(JSON.stringify(postMessage.mock.calls)).toContain('another-server/1')
  renderWith(<Banners />, client)
  const now = { type: 'mac_agent_now', stopped: false }
  act(() => void shell.bridge.receive({ ...now, offers_another_server: true }))
  expect(screen.getByText(/plan and payment.*gone for good.*Your messages, threads and schedules stay/)).toBeTruthy()
  expect(screen.getByText('Retry now')).toBeTruthy()
  fireEvent.click(screen.getByText('Use another server…'))
  expect(postMessage).toHaveBeenCalledWith({
    type: 'mac_settings_open',
    section: 'setup',
    row: 'join_server',
    sheet: true,
  })
  act(() => void shell.bridge.receive(now))
  expect(screen.queryByText('Use another server…')).toBeNull()
  detach()
})
