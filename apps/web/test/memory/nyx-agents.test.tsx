// Memory > Nyx > Add Nyx to agents: the rows a Mac reports (off, pending, on, failed, unavailable, and a thread that uses Main), the
// ask a box sends (the agent and the address on screen), the sign-in link that opens only on the saved Nyx, and a Mac that does not
// list nyx-agents/1 (every box off and disabled, nothing asked). Real components, a scripted NyxReadClient standing in for the Mac.

import type { ThreadT } from '@talos-app/protocol'
import { NYX_AGENTS_FEATURE } from '@talos-app/protocol'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import type { NyxAgentRow, NyxReadClient, NyxReadResult } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const SAVED = 'https://nyx.example.com/'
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

const thread = (id: string, name: string): ThreadT => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
})
const ok = (agents: NyxAgentRow[], url?: string): NyxReadResult => ({ state: 'ok', agents, ...(url ? { url } : {}) })

function mount(first: NyxReadResult | Error, listed = true) {
  const next = {
    agents: first as NyxReadResult | Error,
    add: ok([]) as NyxReadResult | Error,
    remove: ok([]) as NyxReadResult | Error,
  }
  const run = (k: keyof typeof next) =>
    vi.fn(async (..._a: unknown[]) => {
      const r = next[k]
      if (r instanceof Error) throw r
      return r
    })
  const nyx = { agents: run('agents'), agentAdd: run('add'), agentRemove: run('remove') }
  const c: FakeClient = setup()
  c.store.setState((s) => ({
    config: s.config ? { ...s.config, memory: { nyx_url: SAVED } } : s.config,
    threads: [...s.threads, thread('trip', 'Trip'), thread('shared', 'Shared one')],
    presence: {
      ...s.presence,
      features: [
        ...(s.presence.features ?? []).filter((f) => f !== NYX_AGENTS_FEATURE),
        ...(listed ? [NYX_AGENTS_FEATURE] : []),
      ],
    },
  }))
  Object.assign(c, {
    nyxRead: {
      status: vi.fn(),
      signIn: vi.fn(),
      search: vi.fn(),
      open: vi.fn(),
      signOut: vi.fn(),
      ...nyx,
    } as unknown as NyxReadClient,
  })
  renderWith(<MemoryScreen />, c, '/memory')
  return { c, nyx, next }
}
const box = (id: string) => screen.findByTestId(`nyx-agent-${id}`) as Promise<HTMLInputElement>
const stateOf = (id: string) => document.getElementById(`nyx-agent-state-${id}`)?.textContent

describe('the rows a Mac reports', () => {
  it('shows off, pending, on with its tools, failed with why, unavailable and uses Main, each with its own box', async () => {
    mount(
      ok([
        { id: 'main', state: 'on', tools: ['nyx_search', 'nyx_open'] },
        { id: 'trip', state: 'failed', why: 'The session could not connect to Nyx.' },
        { id: 'shared', state: 'uses_main' },
      ]),
    )
    expect((await box('main')).checked).toBe(true)
    await waitFor(() => expect(stateOf('main')).toBe('On: nyx_search, nyx_open'))
    expect(stateOf('trip')).toBe('Did not work: The session could not connect to Nyx.')
    expect((await box('trip')).checked).toBe(true)
    expect(stateOf('shared')).toBe('Uses Main')
    expect((await box('shared')).disabled).toBe(true)
    expect((await box('shared')).checked).toBe(false)
  })

  it('shows an agent the Mac did not list as off, a pending one as checked and waiting, and a state it does not know as not available', async () => {
    mount(
      ok([
        { id: 'main', state: 'pending', why: 'Configured, not checked.' },
        { id: 'trip', state: 'from_the_future' },
      ]),
    )
    await waitFor(() => expect(stateOf('main')).toBe('Waiting: Configured, not checked.'))
    expect((await box('main')).checked).toBe(true)
    expect(stateOf('trip')).toBe('Not available')
    expect((await box('trip')).disabled).toBe(true)
    expect(stateOf('shared')).toBe('Off')
    expect((await box('shared')).checked).toBe(false)
  })

  it('a Mac that does not list nyx-agents/1: every box off and disabled, it says why, and nothing is asked', async () => {
    const { nyx } = mount(ok([{ id: 'main', state: 'on' }]), false)
    const list = screen.getByTestId('nyx-agents')
    expect(within(list).getByText('This needs a newer Talos on your Mac.')).toBeTruthy()
    for (const b of within(list).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(b.disabled).toBe(true)
      expect(b.checked).toBe(false)
    }
    expect(nyx.agents).not.toHaveBeenCalled()
    expect(within(list).queryByRole('button', { name: 'Check again' })).toBeNull()
  })

  it('a Mac that is away says so, and no row claims to be on', async () => {
    mount(new TalosClientError('mac_offline', 'away'))
    await screen.findByText("Your Mac is offline, so Nyx can't be connected now.")
    expect((await box('main')).checked).toBe(false)
    expect(stateOf('main')).toBe('Off')
  })
})

describe('the asks', () => {
  it('a box that is turned on asks for that agent with the saved address, and takes the Mac’s rows', async () => {
    const m = mount(ok([]))
    m.next.add = ok([{ id: 'trip', state: 'pending', why: 'Takes effect when the agent restarts.' }])
    await userEvent.click(await box('trip'))
    expect(m.nyx.agentAdd).toHaveBeenCalledWith('trip', SAVED)
    await waitFor(() => expect(stateOf('trip')).toBe('Waiting: Takes effect when the agent restarts.'))
    expect((await box('trip')).checked).toBe(true)
  })

  it('opens the Nyx sign-in the Mac asks for only when it is on the saved Nyx, and keeps it as a link', async () => {
    const m = mount(ok([]))
    m.next.add = ok([{ id: 'main', state: 'pending' }], 'https://nyx.example.com/authorize?client_id=c1&state=s1')
    await userEvent.click(await box('main'))
    const link = await screen.findByRole('link', { name: 'Sign in to Nyx to finish' })
    expect(link.getAttribute('href')).toBe('https://nyx.example.com/authorize?client_id=c1&state=s1')
    expect(opened).toHaveBeenCalledWith('https://nyx.example.com/authorize?client_id=c1&state=s1')
  })

  it('refuses a sign-in address on another host, and a thread box turned off asks to remove and says what stays for a while', async () => {
    const m = mount(ok([{ id: 'trip', state: 'on' }]))
    m.next.add = ok(
      [
        { id: 'main', state: 'pending' },
        { id: 'trip', state: 'on' },
      ],
      'https://evil.example.com/authorize?x=1',
    )
    await userEvent.click(await box('main'))
    await waitFor(() => expect(stateOf('main')).toBe('Waiting'))
    expect(screen.queryByRole('link', { name: 'Sign in to Nyx to finish' })).toBeNull()
    expect(opened).not.toHaveBeenCalled()
    await userEvent.click(await box('trip'))
    expect(m.nyx.agentRemove).toHaveBeenCalledWith('trip', SAVED)
    await screen.findByText(/keeps Nyx for up to 15 minutes/)
  })

  it('a failed ask says so and leaves the box as the Mac last said', async () => {
    const m = mount(ok([]))
    m.next.add = new TalosClientError('mac_offline', 'away')
    await userEvent.click(await box('main'))
    await screen.findByText("Your Mac is offline, so Nyx can't be connected now.")
    expect((await box('main')).checked).toBe(false)
  })
})
