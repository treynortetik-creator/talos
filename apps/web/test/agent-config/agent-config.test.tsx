import { checkConfigPatch, verifyOwnerFrame } from '@talos-app/protocol'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

  it('a config that moved under an open draft is merged: Save sends only the edit, on the new rev', async () => {
    const client = setup()
    renderWith(<AgentSettingsSection readOnly={false} />, client)
    const name = screen.getByLabelText('Agent name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Atlas')
    client.store.setState((s) => (s.config ? { ...s, config: { ...s.config, rev: s.config.rev + 1 } } : s))
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await screen.findByText('Saved.')).toBeTruthy()
    const frame = client.sent.at(-1) as Record<string, unknown>
    expect(frame.patch).toEqual({ agent: { name: 'Atlas' } })
    expect(frame.base_rev).toBe(cfg().rev + 1)
  })
})
