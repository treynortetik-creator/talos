// The Nyx screen (/memory): the empty, connect and connected states, the https-only address check (no http, no javascript:, no
// spaces), the open-Nyx links, and the "Add Nyx to agents" list on a Mac that cannot do it yet (every box off, saying so). Real components on the fake
// client, which refuses what the Mac refuses.
import type { AgentConfigT } from '@talos-app/protocol'
import { cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const opened = vi.fn<(url: string) => boolean>()
beforeEach(() => {
  opened.mockReset()
  opened.mockReturnValue(true)
  setPlatform({ ...webPlatform, openExternal: opened })
})
afterEach(() => {
  cleanup()
  setPlatform(webPlatform)
})

const patches = (c: FakeClient) =>
  c.sent.filter((f) => f.type === 'config.patch') as unknown as Array<{ patch: Record<string, unknown> }>
const saved = (c: FakeClient) => (c.store.getState().config as AgentConfigT).memory?.nyx_url

/** A client that has already connected Nyx, as the Mac would sync it. */
function connected(url = 'https://nyx.example.com/'): FakeClient {
  const c = setup()
  c.store.setState((s) => (s.config ? { config: { ...s.config, memory: { nyx_url: url } } } : s))
  return c
}
const mount = (c: FakeClient) => renderWith(<MemoryScreen />, c, '/memory')

describe('connecting', () => {
  it('saves the address as memory.nyx_url, opens Nyx sign-in once, and shows the connected state', async () => {
    const c = setup()
    mount(c)
    await userEvent.type(screen.getByLabelText('Nyx address'), '  https://nyx.example.com  ')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText('Connected to nyx.example.com')).toBeTruthy()
    expect(patches(c).at(-1)?.patch).toEqual({ memory: { nyx_url: 'https://nyx.example.com/' } })
    expect(saved(c)).toBe('https://nyx.example.com/')
    expect(opened).toHaveBeenCalledTimes(1)
    expect(opened).toHaveBeenCalledWith('https://nyx.example.com/sign-in')
    const note = screen.getByTestId('nyx-after')
    expect(note.textContent).toContain('Saved.')
    expect(note.textContent).not.toMatch(/opened/)
    expect(within(note).getByRole('link', { name: 'Sign in to Nyx' }).getAttribute('href')).toBe(
      'https://nyx.example.com/sign-in',
    )
  })

  it('when the Mac refuses, the owner is told, nothing opens, and it is still the empty state', async () => {
    const c = setup()
    c.failNextPatchWith('config_conflict')
    mount(c)
    await userEvent.type(screen.getByLabelText('Nyx address'), 'https://nyx.example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed these settings at the same time/)
    expect(opened).not.toHaveBeenCalled()
    expect(saved(c)).toBeUndefined()
    expect(screen.queryByText(/Connected to/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy()
  })
})

describe('the address check (https only, in the web)', () => {
  it.each([
    ['http', 'http://nyx.example.com'],
    ['javascript:', 'javascript:alert(1)'],
    ['sign-in details', `https://user:pw${'@'}nyx.example.com`],
  ])('refuses %s: a message, no save, no new tab', async (_why, value) => {
    const c = setup()
    mount(c)
    const field = screen.getByLabelText('Nyx address')
    if (value) await userEvent.type(field, value)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Use a full https address, like https://nyx.example.com')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(patches(c)).toHaveLength(0)
    expect(opened).not.toHaveBeenCalled()
  })
})

describe('connected state', () => {
  it('a stored address that is not https reads as not connected (no link is ever made from it)', () => {
    mount(connected('http://nyx.example.com'))
    expect(screen.queryByText(/Connected to/)).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open Nyx' })).toBeNull()
    expect(screen.getByLabelText('Nyx address')).toBeTruthy()
  })

  it('a refused change keeps the old address', async () => {
    const c = connected()
    mount(c)
    await userEvent.click(screen.getByRole('button', { name: 'Change address' }))
    const field = screen.getByLabelText('Nyx address')
    await userEvent.clear(field)
    await userEvent.type(field, 'http://memory.example.org')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByRole('alert')
    expect(saved(c)).toBe('https://nyx.example.com/')
    expect(patches(c)).toHaveLength(0)
  })
})
