// Audit D32: Settings > Agent used to keep its draft in component state, so leaving the screen (another section, the
// phone's back button, the edge swipe) dropped the edits silently. The draft now lives in draftStore.ts.
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { getAgentDraftState, resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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
