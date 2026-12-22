// Settings → Agent: Restart agent and Main supervisor controls. Restoring the last good setup is done at the computer, and the screen says where.
import { AgentRecoverFrame, newUlid, PresenceFrame, RECOVER_SENT_TEXT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { onPresence } from '../../src/lib/socket-frames-threads.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => resetAgentDraft())
afterEach(cleanup)

const recoverFrames = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'agent.recover')

describe('recover buttons', () => {
  it('sends signed Start Main and Stop Main actions on a supporting home', async () => {
    const c = setup()
    c.store.setState((s) => ({ presence: { ...s.presence, features: ['main-control/1'] } }))
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    for (const [label, action] of [
      ['Stop Main', 'stop'],
      ['Start Main', 'start'],
    ]) {
      await userEvent.click(await screen.findByRole('button', { name: label }))
      await waitFor(() => expect(recoverFrames(c).at(-1)).toMatchObject({ action, osig: expect.any(String) }))
    }
  })

  it('Restart agent sends one signed frame and shows the Mac’s answer; there is no restore button and no line naming a Mac menu item that does not exist', async () => {
    const c = setup()
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect(await screen.findByText(RECOVER_SENT_TEXT)).toBeTruthy()
    const [f] = recoverFrames(c)
    expect(AgentRecoverFrame.safeParse(f).success).toBe(true)
    expect(f).toMatchObject({ action: 'restart' })
    expect(screen.queryByRole('button', { name: 'Stop Main' })).toBeNull()
    expect(f?.stepup_token).toBeUndefined()
    expect(screen.queryByRole('button', { name: /restore/i })).toBeNull()
    // the Mac has no such menu item, so nothing names one
    expect(screen.queryByTestId('agent-recover-restore-note')).toBeNull()
    expect(screen.queryByText(/Restore last good setup/)).toBeNull()
    expect(recoverFrames(c)).toHaveLength(1)
  })

  it("an older bridge's 'windows' host gets the generic line, not a Mac's and not a tray's", async () => {
    const c = setup()
    c.store.setState((s) => ({ presence: { ...s.presence, features: ['host/windows'] } }))
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    expect((await screen.findByTestId('agent-recover-restore-note')).textContent).toBe(
      'To put back the last good setup, do it on your computer, not from here.',
    )
  })

  it('with no known host the line is the generic one', async () => {
    const c = setup()
    c.store.setState((s) => ({ presence: { ...s.presence, features: [] } }))
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    expect((await screen.findByTestId('agent-recover-restore-note')).textContent).toBe(
      'To put back the last good setup, do it on your computer, not from here.',
    )
  })

  it('a failed answer is shown as an alert', async () => {
    const c = setup()
    c.failNextRecoverWith('There is no saved setup to put back.')
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect((await screen.findByRole('alert')).textContent).toContain('no saved setup')
  })

  it('with the Mac offline it says so and offers no button that cannot work; nothing is sent', async () => {
    const c = setup()
    c.setMacOnline(false) // the row reads the Mac's presence itself (settings/offline.ts), as the screen does
    renderWith(<AgentSettingsSection readOnly={true} />, c)
    expect((await screen.findByTestId('agent-recover-offline')).textContent).toContain(
      'Recovery needs the Mac app running',
    )
    expect(screen.queryByRole('button', { name: 'Restart agent' })).toBeNull()
    expect(recoverFrames(c)).toHaveLength(0)
  })

  /** The agent's bridge is down, and the Mac's helper answers for it: the Mac itself is on. */
  const disconnected = (o: { config?: null } = {}) => {
    const c = setup()
    c.store.setState((s) => ({
      ...o,
      presence: {
        ...s.presence,
        bridge_online: false,
        restart_helper: true,
        features: [...(s.presence.features ?? []), 'main-control/1'],
      },
    }))
    renderWith(<AgentSettingsSection readOnly={true} />, c)
    return c
  }

  it('a disconnected agent on a Mac that is on: Restart agent works, and the phone says restarting, then back', async () => {
    const c = disconnected()
    expect(screen.queryByTestId('agent-recover-offline')).toBeNull()
    expect(screen.queryByText(/Your Mac is offline/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop Main' })).toBeNull() // only a restart can reach it now
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect(await screen.findByText(/Restarting/)).toBeTruthy()
    expect(recoverFrames(c)).toHaveLength(1)
    expect(recoverFrames(c)[0]).toMatchObject({ action: 'restart', osig: expect.any(String) })
    act(() => c.setMacOnline(true))
    expect(await screen.findByText('The agent is back.')).toBeTruthy()
  })

  it('the button comes and goes with the relay’s own presence frames, on a phone that is already open', async () => {
    const c = setup()
    c.setMacOnline(false)
    renderWith(<AgentSettingsSection readOnly={true} />, c)
    const presence = (extra: object) =>
      act(() =>
        onPresence(
          {
            appliedSync: { seen: false },
            set: (fn: (s: never) => object) => c.store.setState(fn(c.store.getState() as never)),
          } as never,
          PresenceFrame.parse({
            v: 1,
            id: newUlid(),
            type: 'presence',
            ts: new Date().toISOString(),
            bridge_online: false,
            last_seen: new Date().toISOString(),
            queue_depth: 0,
            ...extra,
          }),
        ),
      )
    presence({})
    expect(await screen.findByTestId('agent-recover-offline')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restart agent' })).toBeNull()
    presence({ restart_helper: true })
    expect(await screen.findByRole('button', { name: 'Restart agent' })).toBeTruthy()
    expect(screen.queryByTestId('agent-recover-offline')).toBeNull()
    presence({}) // the Mac went to sleep
    expect(await screen.findByTestId('agent-recover-offline')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restart agent' })).toBeNull()
  })

  it('a stuck agent that is still connected: its drop after the tap reads as restarting, then back', async () => {
    const c = setup()
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    await screen.findByText(RECOVER_SENT_TEXT)
    act(() => c.setMacOnline(false))
    expect(await screen.findByText(/Restarting the agent/)).toBeTruthy()
    act(() => c.setMacOnline(true))
    expect(await screen.findByText('The agent is back.')).toBeTruthy()
  })

  it('a second tap while it is restarting sends nothing and says one is already under way', async () => {
    const c = disconnected()
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    await screen.findByText(/Restarting/)
    await userEvent.click(screen.getByRole('button', { name: 'Restart agent' }))
    expect(await screen.findByText(/already under way/)).toBeTruthy()
    expect(recoverFrames(c)).toHaveLength(1)
  })

  it('a refusal at the Mac is shown, never "restarting", and the button works again', async () => {
    const c = disconnected()
    c.failNextRecoverWith('Your Mac does not know this device, so nothing was restarted.')
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect((await screen.findByRole('alert')).textContent).toContain('does not know this device')
    expect(screen.queryByText(/Restarting/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Restart agent' }))
    await waitFor(() => expect(recoverFrames(c)).toHaveLength(2))
  })

  it('the button is there before the settings have ever loaded', async () => {
    const c = disconnected({ config: null })
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    await waitFor(() => expect(recoverFrames(c)).toHaveLength(1))
  })

  it('an agent that does not come back is said plainly, and the owner can ask again', async () => {
    const c = disconnected()
    const restart = await screen.findByRole('button', { name: 'Restart agent' })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      fireEvent.click(restart)
      await screen.findByText(/Restarting/)
      await act(async () => void (await vi.advanceTimersByTimeAsync(3 * 60_000)))
      expect((await screen.findByRole('alert')).textContent).toContain('has not come back')
      fireEvent.click(restart)
      await waitFor(() => expect(recoverFrames(c)).toHaveLength(2))
    } finally {
      vi.useRealTimers()
    }
  })

  const setStatus = (
    c: ReturnType<typeof setup>,
    state: 'working' | 'idle' | 'needs_you',
    since = new Date().toISOString(),
  ) => c.store.setState((s) => ({ statuses: { ...s.statuses, general: { thread_id: 'general', state, since } } }))

  it('mid-task it says plainly that the agent is working and offers Restart now or Cancel; nothing is sent first', async () => {
    const c = setup()
    setStatus(c, 'working')
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect((await screen.findByRole('status')).textContent).toContain('The agent is working on a task.')
    expect(recoverFrames(c)).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('button', { name: 'Restart now' })).toBeNull()
    expect(recoverFrames(c)).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Restart agent' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Restart now' }))
    await waitFor(() => expect(recoverFrames(c)).toHaveLength(1))
  })

  it('idle, or waiting on the owner, restarts at once with nothing asked', async () => {
    for (const state of ['idle', 'needs_you'] as const) {
      const c = setup()
      setStatus(c, state)
      renderWith(<AgentSettingsSection readOnly={false} />, c)
      await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
      await waitFor(() => expect(recoverFrames(c)).toHaveLength(1))
      expect(screen.queryByRole('button', { name: 'Restart now' })).toBeNull()
      cleanup()
    }
  })

  it('an old working row is still working: the Mac said so, and the app does not guess it away', async () => {
    const c = setup()
    setStatus(c, 'working', new Date(Date.now() - 7 * 3_600_000).toISOString())
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect(await screen.findByRole('button', { name: 'Restart now' })).toBeTruthy()
    expect(recoverFrames(c)).toHaveLength(0)
  })
})
