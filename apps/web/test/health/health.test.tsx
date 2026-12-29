import { AgentRecoverFrame } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { HealthBanner } from '../../src/features/health/HealthBanner.tsx'
import { HealthScreen } from '../../src/features/health/HealthScreen.tsx'
import { NotConnectedYet, useNeverConnected } from '../../src/features/health/NotConnectedYet.tsx'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { StartAgentButton } from '../../src/features/threads/StartAgentButton.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { AT, statusOf } from './status.ts'

function AgentScreen() {
  return useNeverConnected() ? <NotConnectedYet /> : <p>Agent screen</p>
}

describe('agent away', () => {
  afterEach(() => {
    cleanup()
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    vi.unstubAllGlobals()
  })

  const HOUR_AGO = new Date(Date.now() - 3600_000).toISOString()
  function show(ui: React.ReactElement) {
    const status = statusOf({
      bridge: { online: false, last_seen: HOUR_AGO, down_since: HOUR_AGO, auth_refused_at: HOUR_AGO },
    })
    vi.stubGlobal('fetch', async () => Response.json(status))
    const client = setup()
    client.store.setState((s) => ({
      connection: 'online',
      presence: { ...s.presence, bridge_online: false, last_seen: HOUR_AGO, restart_helper: true },
    }))
    renderWith(<MetaProvider store={createMetaStore()}>{ui}</MetaProvider>, client)
  }
  const restart = () => screen.queryByRole('button', { name: 'Restart' })

  describe('no restart where it could not work', () => {
    it('the server refused the computer’s key: that message, and no restart, on Home and Health', async () => {
      show(<HealthBanner />)
      await waitFor(() => expect(screen.getByTestId('health-banner').getAttribute('data-kind')).toBe('key_refused'))
      expect(restart()).toBeNull()
      cleanup()
      show(<HealthScreen />)
      await screen.findByTestId('health-row-bridge')
      await waitFor(() => expect(restart()).toBeNull())
    })
  })
})

describe('first connection', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function setup(refused = false) {
    const status = statusOf({
      bridge: { online: false, last_seen: null, down_since: null, ...(refused && { auth_refused_at: AT }) },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(status)),
    )
    const client = createFakeClient()
    client.store.setState((s) => ({
      connection: 'online',
      lastSeq: 0,
      threads: [],
      config: null,
      presence: { ...s.presence, bridge_online: false, last_seen: null },
    }))
    render(
      <ClientProvider client={client}>
        <AgentScreen />
      </ClientProvider>,
    )
    return client
  }

  it('shows a refused key instead of asking to start Talos', async () => {
    setup(true)
    await screen.findByText(/server doesn't recognize it/)
    expect(screen.queryByText(/Start Talos/)).toBeNull()
  })

  it('shows the absent computer and recovers on the same screen after retry', async () => {
    const client = setup()
    const hops = within(screen.getByRole('list', { name: 'Connection hops' })).getAllByRole('listitem')
    expect(hops[1]?.textContent).toMatch(/Mac.*Failed/i)
    await screen.findByText(/Start Talos/)
    // The Health response can observe the bridge before socket presence catches up.
    vi.mocked(fetch).mockImplementation(async () => Response.json(statusOf()))
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }))
    await waitFor(() => expect(hops[1]?.textContent).toMatch(/Connected/))
    act(() => client.store.setState({ connection: 'connecting' }))
    const pending = within(screen.getByRole('list', { name: 'Connection hops' }))
    expect(pending.getAllByText('Unknown')).toHaveLength(2)
    expect(screen.queryByText('Agent screen')).toBeNull()
    act(() =>
      client.store.setState((s) => ({ connection: 'online', presence: { ...s.presence, bridge_online: true } })),
    )
    expect(screen.queryByRole('list', { name: 'Connection hops' })).toBeNull()
    expect(screen.getByText('Agent screen')).toBeTruthy()
  })
})

// #2452: "Restart" beside "Your agent is disconnected." restarts right there, with the same signed request as Settings → Restart agent.
// One request per client: every place shows it as running, a second tap sends nothing, and leaving a page does not lose it.
describe('restart in place', () => {
  beforeEach(() => resetAgentDraft())
  afterEach(() => {
    cleanup()
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const HOUR_AGO = new Date(Date.now() - 3600_000).toISOString()
  const frames = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'agent.recover')
  const button = () => screen.queryByRole('button', { name: 'Restart' })

  /** The agent has been gone for an hour; its computer is on and its helper listens. */
  function away(ui: React.ReactElement) {
    const status = statusOf({
      at: new Date().toISOString(),
      mac_problems: ['bridge_offline'],
      mod: { state: 'unknown', last_seen: null, expected: true } as never,
      bridge: { online: false, last_seen: HOUR_AGO, down_since: HOUR_AGO },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(status), { status: 200 })),
    )
    const c = setup()
    c.store.setState((s) => ({
      connection: 'online',
      presence: { ...s.presence, bridge_online: false, last_seen: HOUR_AGO, restart_helper: true },
    }))
    renderWith(ui, c)
    return c
  }
  const shown = async () => {
    await waitFor(() => expect(button()).not.toBeNull())
    return button() as HTMLElement
  }

  describe('Restart in the banner restarts at once', () => {
    it('a tap sends exactly one signed agent.recover restart, and the place says Restarting… while it runs', async () => {
      const c = away(<Banners />)
      const b = await shown()
      expect(b.tagName).toBe('BUTTON')
      fireEvent.click(b)
      await waitFor(() => expect(frames(c)).toHaveLength(1))
      expect(AgentRecoverFrame.safeParse(frames(c)[0]).success).toBe(true)
      expect(frames(c)[0]).toMatchObject({ action: 'restart', osig: expect.any(String) })
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Restarting…' }).getAttribute('aria-busy')).toBe('true'),
      )
      expect((screen.getByRole('button', { name: 'Restarting…' }) as HTMLButtonElement).disabled).toBe(false)
    })

    it('a refusal is said there, in the words of the settings page, and Restart works again', async () => {
      const c = away(<Banners />)
      c.failNextRecoverWith('The agent was restarted less than 2 minutes ago. Give it a moment, then try again.')
      fireEvent.click(await shown())
      const note = await screen.findByTestId('banner-note')
      expect(note.textContent).toMatch(/restarted a moment ago/)
      expect(note.querySelector('.text-danger')).toBeNull() // nothing is broken
      expect(button()?.closest('div')?.contains(note)).toBe(false) // under the line, never beside the button
      expect(screen.queryByText(/Restarting/)).toBeNull()
      fireEvent.click(await shown())
      await waitFor(() => expect(frames(c)).toHaveLength(2))
    })
  })

  it('Start: a refusal after an ok still shows and frees the button', async () => {
    const c = setup()
    renderWith(<StartAgentButton />, c)
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(frames(c)).toHaveLength(1))
    const control_id = (frames(c)[0] as { control_id: string }).control_id
    const at = new Date().toISOString()
    act(() => c.emit('agent.recover.result', { control_id, ok: true, text: 'Starting', at }))
    act(() => c.emit('agent.recover.result', { control_id, ok: false, text: 'It did not start.', at }))
    expect(await screen.findByText('It did not start.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy()
  })
})
