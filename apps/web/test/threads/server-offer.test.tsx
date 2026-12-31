import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { attachShell } from '../../src/features/native/attach.ts'
import { takeMacAgentNow } from '../../src/features/settings/thismac/agentNow.ts'
import { PhoneCard } from '../../src/features/start/PhoneCard.tsx'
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

it('the question about the phone waits for the end of the setup interview and of the agent’s own questions', () => {
  const client = setup()
  takeMacAgentNow(false, undefined, undefined, false, true)
  renderWith(<PhoneCard threadId="general" />, client)
  const all: unknown[] = []
  const after = (author: string, text: string, choices?: string[]) => {
    all.push({ id: `m${all.length}`, thread_id: 'general', author, kind: 'text', text, choices })
    act(() => client.store.setState({ messages: { general: [...all] } } as never))
    return screen.queryByTestId('phone-card') !== null
  }
  const early = [
    after('agent', 'Shall I remind you?', ['Yes', 'Stop here']),
    after('owner', 'Yes'),
    after('agent', 'Shall this Mac stay awake?', ['Yes, keep it awake', 'No, let it sleep']),
    after('owner', 'No, let it sleep'),
    after('agent', 'This is what I know now:', ['Looks right', 'Change something']),
    after('owner', 'Change something'),
    after('agent', 'What should I change?', ['You']),
    after('agent', 'This is what I know now:', ['Looks right', 'Change something']),
    after('owner', 'Looks right'),
  ]
  expect(early).not.toContain(true)
  const helped = [after('agent', 'For **who?** Say it.'), after('owner', 'Me'), after('agent', 'So?\n\nHi ?a=1')]
  const project = [after('agent', 'And now?', ['Start a project']), after('owner', 'Start a project')]
  expect([...helped, ...project]).toEqual([false, false, true, false, true])
})
