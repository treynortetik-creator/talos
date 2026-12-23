// #2452: "Restart" beside "Your agent is disconnected." restarts right there, with the same signed request as Settings → Restart agent.
// One request per client: every place shows it as running, a second tap sends nothing, and leaving a page does not lose it.

import { AgentRecoverFrame } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { BACK_WAIT_MS, WAIT_MS } from '../../src/features/agent-config/agentRestart.ts'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from './status.ts'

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
    expect(b.className).toContain('min-h-11')
    fireEvent.click(b)
    await waitFor(() => expect(frames(c)).toHaveLength(1))
    expect(AgentRecoverFrame.safeParse(frames(c)[0]).success).toBe(true)
    expect(frames(c)[0]).toMatchObject({ action: 'restart', osig: expect.any(String) })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Restarting…' }).getAttribute('aria-busy')).toBe('true'),
    )
    expect((screen.getByRole('button', { name: 'Restarting…' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a double tap sends one frame', async () => {
    const c = away(<Banners />)
    const b = await shown()
    fireEvent.click(b)
    fireEvent.click(b)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restarting…' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Restarting…' }))
    await waitFor(() => expect(frames(c)).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 50)) // timing-ok: a negative check, a second frame would land by now
    expect(frames(c)).toHaveLength(1)
  })

  it('a refusal is said there, in the words of the settings page, and Restart works again', async () => {
    const c = away(<Banners />)
    c.failNextRecoverWith('The agent was restarted less than 2 minutes ago. Give it a moment, then try again.')
    fireEvent.click(await shown())
    const note = await screen.findByTestId('banner-note')
    expect(note.textContent).toBe('It was restarted a moment ago. Give it two minutes.')
    expect(note.querySelector('.text-danger')).toBeNull() // nothing is broken
    expect(button()?.closest('div')?.contains(note)).toBe(false) // under the line, never beside the button
    expect(screen.queryByText(/Restarting/)).toBeNull()
    fireEvent.click(await shown())
    await waitFor(() => expect(frames(c)).toHaveLength(2))
  })

  it('no answer after 30 s is said there', async () => {
    const c = away(<Banners />)
    c.silenceNextRecover()
    const b = await shown()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(b)
    await waitFor(() => expect(frames(c)).toHaveLength(1)) // signed and sent before the clock jumps
    await act(async () => void (await vi.advanceTimersByTimeAsync(WAIT_MS + 1000)))
    expect(frames(c)).toHaveLength(1)
    const note = await screen.findByTestId('banner-note')
    expect(note.textContent).toContain('did not answer')
    expect(note.querySelector('.text-danger')).not.toBeNull()
  })

  it('too long: the agent does not return, and it is said', async () => {
    const c = away(<Banners />)
    const b = await shown()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(b)
    await screen.findByRole('button', { name: 'Restarting…' })
    await act(async () => void (await vi.advanceTimersByTimeAsync(BACK_WAIT_MS + 1000)))
    expect((await screen.findByTestId('banner-note')).textContent).toContain('has not come back')
    expect(frames(c)).toHaveLength(1)
  })
})

describe('an old answer is not shown at a later disconnect', () => {
  const REFUSED = 'The agent was restarted less than 2 minutes ago. Give it a moment, then try again.'
  it('refused in Settings while connected, dropped hours later: the bar says nothing of it', async () => {
    const c = setup()
    c.store.setState((s) => ({ presence: { ...s.presence, restart_helper: true } }))
    renderWith(
      <>
        <AgentSettingsSection readOnly={false} />
        <Banners />
      </>,
      c,
    )
    c.failNextRecoverWith(REFUSED)
    const b = await screen.findByRole('button', { name: 'Restart agent' })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(b)
    expect((await screen.findByRole('alert')).textContent).toContain('less than 2 minutes ago')
    vi.setSystemTime(Date.now() + 3 * 3600_000)
    act(() => c.setMacOnline(false))
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)))
    expect(screen.queryByTestId('banner-note')).toBeNull()
    expect(screen.queryByText(/less than 2 minutes ago/)).toBeNull()
  })
})

describe('one restart for every place', () => {
  it('started in the banner, shown as running on the settings page, and not sent twice from there', async () => {
    const c = away(
      <>
        <Banners />
        <AgentSettingsSection readOnly={true} />
      </>,
    )
    fireEvent.click(await shown())
    expect(await screen.findByText(/Restarting the agent. This can take/)).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect(await screen.findByText(/already under way/)).toBeTruthy()
    expect(frames(c)).toHaveLength(1)
  })
})
