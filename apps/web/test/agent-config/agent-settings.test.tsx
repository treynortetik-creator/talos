import { AgentRecoverFrame, checkConfigPatch, RECOVER_SENT_TEXT, verifyOwnerFrame } from '@talos-app/protocol'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { getAgentDraftState, resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { SETUP_KICKOFF, SETUP_THREAD_ID, startSetup } from '../../src/features/agent-config/setupThread.ts'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

describe('agent config', () => {
  // The draft lives in a module store (D32), so each test starts from none.
  beforeEach(() => resetAgentDraft())

  const cfg = () => {
    const c = setup().store.getState().config
    if (!c) throw new Error('fake client has no config')
    return c
  }

  describe('AgentSettingsSection', () => {
    it('an edit produces a signed merge patch with the current base_rev', async () => {
      const client = setup()
      const rev = cfg().rev
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      const name = screen.getByLabelText('Agent name')
      await userEvent.clear(name)
      await userEvent.type(name, 'Atlas')
      await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      await waitFor(() => expect(client.store.getState().config?.agent.name).toBe('Atlas'))
      const frame = client.sent.at(-1) as Record<string, unknown>
      expect(frame.type).toBe('config.patch')
      expect(frame.base_rev).toBe(rev)
      expect(frame.patch).toEqual({ agent: { name: 'Atlas' } })
      expect(checkConfigPatch(frame.patch).ok).toBe(true)
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      expect(await screen.findByText('Saved.')).toBeTruthy()
    })

    it('when the Mac answers config_conflict the edits are kept, not thrown away', async () => {
      const client = setup()
      client.failNextPatchWith('config_conflict')
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      const name = screen.getByLabelText('Agent name')
      await userEvent.clear(name)
      await userEvent.type(name, 'Atlas')
      await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/changed on another device/)
      expect((screen.getByLabelText('Agent name') as HTMLInputElement).value).toBe('Atlas')
      expect(screen.getByTestId('agent-unsaved')).toBeTruthy()
      expect(client.sent).toHaveLength(0)
    })
  })
})

// Settings → Agent: Restart agent and Main supervisor controls. Restoring the last good setup is done at the computer, and the screen says where.
describe('agent recover', () => {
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

    it('a restart the Mac refuses says why', async () => {
      const c = setup()
      c.failNextRecoverWith('There is no saved setup to put back.')
      renderWith(<AgentSettingsSection readOnly={false} />, c)
      await userEvent.click(await screen.findByRole('button', { name: 'Restart agent' }))
      expect((await screen.findByRole('alert')).textContent).toContain('no saved setup')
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
})

// Audit D32: Settings > Agent used to keep its draft in component state, so leaving the screen (another section, the
// phone's back button, the edge swipe) dropped the edits silently. The draft now lives in draftStore.ts.
describe('draft persist', () => {
  beforeEach(() => resetAgentDraft())
  afterEach(cleanup)

  const nameBox = () => screen.getByLabelText('Agent name') as HTMLInputElement

  describe('Settings > Agent keeps unsaved edits (D32)', () => {
    it('an edit survives the section being closed and opened again, and says so', async () => {
      const client = setup()
      const first = renderWith(<AgentSettingsSection readOnly={false} />, client)
      expect(screen.queryByTestId('agent-unsaved')).toBeNull()
      await userEvent.clear(nameBox())
      await userEvent.type(nameBox(), 'Atlas')
      expect(screen.getByTestId('agent-unsaved').textContent).toMatch(/Unsaved changes/)
      first.unmount() // every way out of the screen unmounts it
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      expect(nameBox().value).toBe('Atlas')
      expect(screen.getByTestId('agent-unsaved')).toBeTruthy()
      expect(client.sent).toHaveLength(0) // nothing was saved on the way out
    })

    it('a config change made elsewhere while he is away does not cost him the edit (audit finding, D32)', async () => {
      const client = setup()
      const first = renderWith(<AgentSettingsSection readOnly={false} />, client)
      await userEvent.type(nameBox(), 'X')
      first.unmount()
      // What the Notifications switch, a thread edit or the agent creating a thread does: another field, rev + 1.
      client.store.setState((s) =>
        s.config
          ? {
              ...s,
              config: { ...s.config, rev: s.config.rev + 1, owner: { ...s.config.owner, display_name: 'Elsewhere' } },
            }
          : s,
      )
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      expect(nameBox().value.endsWith('X')).toBe(true) // still his edit
      expect((screen.getByLabelText('Your name') as HTMLInputElement).value).toBe('Elsewhere') // untouched field follows
      expect(screen.getByTestId('agent-unsaved').textContent).not.toMatch(/another device/)
      expect(screen.queryByTestId('agent-conflicts')).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      expect(await screen.findByText('Saved.')).toBeTruthy()
      const frame = client.sent.at(-1) as { patch: { agent: { name: string } } }
      expect(Object.keys(frame.patch)).toEqual(['agent']) // only what he changed
      expect(frame.patch.agent.name.endsWith('X')).toBe(true)
      expect(client.store.getState().config?.owner.display_name).toBe('Elsewhere') // and nothing else was overwritten
    })

    it('a field changed on both sides keeps his value and says so', async () => {
      const client = setup()
      const first = renderWith(<AgentSettingsSection readOnly={false} />, client)
      await userEvent.clear(nameBox())
      await userEvent.type(nameBox(), 'Mine')
      first.unmount()
      client.store.setState((s) =>
        s.config
          ? { ...s, config: { ...s.config, rev: s.config.rev + 1, agent: { ...s.config.agent, name: 'Theirs' } } }
          : s,
      )
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      expect(nameBox().value).toBe('Mine')
      expect(screen.getByTestId('agent-conflicts').textContent).toMatch(/Agent name/)
    })

    it('is memory only: signing out empties it, and nothing was ever written to the browser or the stores', async () => {
      const client = setup()
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      await userEvent.type(nameBox(), 'SECRET-EDIT')
      expect(getAgentDraftState().draft?.agentName).toMatch(/SECRET-EDIT/)
      const ls = JSON.stringify({ ...localStorage })
      const ss = JSON.stringify({ ...sessionStorage })
      expect(ls + ss).not.toMatch(/SECRET-EDIT/)
      cleanup() // sign-out leaves the Settings screen
      const storage = createMemoryStorage()
      await clearLocalData(storage) // the one function sign-out, revoke and a 401 all run
      expect(getAgentDraftState().draft).toBeNull()
      expect(getAgentDraftState().baseRev).toBeNull()
      renderWith(<AgentSettingsSection readOnly={false} />, client)
      expect(nameBox().value).not.toMatch(/SECRET-EDIT/)
      expect(screen.queryByTestId('agent-unsaved')).toBeNull()
    })
  })
})

// #860: a name typed while a save is pending must survive the save's acknowledgement.
describe('save while typing', () => {
  beforeEach(() => resetAgentDraft())
  afterEach(cleanup)

  const nameBox = () => screen.getByLabelText('Agent name') as HTMLInputElement

  it('keeps the name typed while the save was pending as an unsaved draft', async () => {
    const c = setup()
    const patch = c.patchConfig.bind(c)
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    c.patchConfig = (async (...a: Parameters<typeof patch>) => {
      await gate
      return patch(...a)
    }) as typeof c.patchConfig
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.clear(nameBox())
    await userEvent.type(nameBox(), 'First')
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await userEvent.clear(nameBox())
    await userEvent.type(nameBox(), 'Second 🌙')
    release()
    await screen.findByText('Saved.')
    await waitFor(() => expect(nameBox().value).toBe('Second 🌙'))
    expect(screen.getByTestId('agent-unsaved')).toBeTruthy()
  })
})

// Settings → Agent: Set up my agent. One Setup thread per agent, however many times Start is tapped.
describe('setup agent', () => {
  beforeEach(() => resetAgentDraft())
  afterEach(cleanup)

  const setupThreads = (c: ReturnType<typeof setup>) =>
    c.store.getState().threads.filter((t) => t.id === SETUP_THREAD_ID)
  const kickoffs = (c: ReturnType<typeof setup>) =>
    c.sent.filter((f) => f.type === 'message' && (f as { text?: string }).text === SETUP_KICKOFF)

  describe('Set up my agent', () => {
    it('two taps of Start make one Setup thread and ask the agent once', async () => {
      const c = setup()
      renderWith(<AgentSettingsSection readOnly={false} />, c)
      const button = await screen.findByRole('button', {
        name: 'Set up my agent',
      })
      await Promise.all([userEvent.click(button), userEvent.click(button)])
      // The thread shows before the kickoff is signed and sent; the open Setup thread is what says the whole run is over.
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/t/${SETUP_THREAD_ID}`))
      expect(setupThreads(c)).toHaveLength(1)
      expect(c.sent.filter((f) => f.type === 'config.patch')).toHaveLength(1)
      expect(kickoffs(c)).toHaveLength(1)
      expect(setupThreads(c)[0]).toMatchObject({
        name: 'Setup',
        kind: 'fixed',
        archived: false,
      })
    })

    it('a refused save says so and sends no message', async () => {
      const c = setup()
      c.failNextPatchWith('bad_frame', 'too many threads')
      renderWith(<AgentSettingsSection readOnly={false} />, c)
      await userEvent.click(await screen.findByRole('button', { name: 'Set up my agent' }))
      expect((await screen.findByRole('alert')).textContent).toContain('Too many threads')
      expect(kickoffs(c)).toHaveLength(0)
    })

    it('brings back an archived Setup thread instead of making a second one', async () => {
      const c = setup()
      await startSetup(c)
      c.store.setState((s) => ({
        ...s,
        threads: s.threads.map((t) => (t.id === SETUP_THREAD_ID ? { ...t, archived: true } : t)),
      }))
      await startSetup(c)
      expect(setupThreads(c)).toHaveLength(1)
      expect(setupThreads(c)[0]?.archived).toBe(false)
    })
  })
})
