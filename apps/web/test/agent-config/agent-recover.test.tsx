// Settings → Agent: Restart agent and Main supervisor controls. Restoring the last good setup is done at the computer, and the screen says where.
import { AgentRecoverFrame, RECOVER_SENT_TEXT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => resetAgentDraft())
afterEach(cleanup)

const recoverFrames = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'agent.recover')

describe('recover buttons', () => {
  it('sends signed Start and Stop actions on a supporting home', async () => {
    const c = setup()
    c.store.setState((s) => ({ presence: { ...s.presence, features: ['main-control/1'] } }))
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    const agent = c.store.getState().config?.agent.name ?? 'Talos'
    for (const [label, action] of [
      [`Stop ${agent}`, 'stop'],
      [`Start ${agent}`, 'start'],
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
    expect(screen.queryByRole('button', { name: /^Stop / })).toBeNull()
    expect(f?.stepup_token).toBeUndefined()
    expect(screen.queryByRole('button', { name: /restore/i })).toBeNull()
    // the Mac has no such menu item, so nothing names one
    expect(screen.queryByTestId('agent-recover-restore-note')).toBeNull()
    expect(screen.queryByText(/Restore last good setup/)).toBeNull()
    expect(recoverFrames(c)).toHaveLength(1)
  })

  it('a failed answer is shown as an alert', async () => {
    const c = setup()
    c.failNextRecoverWith('There is no saved setup to put back.')
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect((await screen.findByRole('alert')).textContent).toContain('no saved setup')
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
    expect(screen.queryByRole('button', { name: /^Stop / })).toBeNull() // only a restart can reach it now
    await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
    expect(await screen.findByText(/Restarting/)).toBeTruthy()
    expect(recoverFrames(c)).toHaveLength(1)
    expect(recoverFrames(c)[0]).toMatchObject({ action: 'restart', osig: expect.any(String) })
    act(() => c.setMacOnline(true))
    expect(await screen.findByText('The agent is back.')).toBeTruthy()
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
})
