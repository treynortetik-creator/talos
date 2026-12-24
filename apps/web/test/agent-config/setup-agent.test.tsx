// Settings → Agent: Set up my agent. One Setup thread per agent, however many times Start is tapped.
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { SETUP_KICKOFF, SETUP_THREAD_ID, startSetup } from '../../src/features/agent-config/setupThread.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => resetAgentDraft())
afterEach(cleanup)

const setupThreads = (c: ReturnType<typeof setup>) => c.store.getState().threads.filter((t) => t.id === SETUP_THREAD_ID)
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

  it('resumes: once the agent has spoken, Start asks again in the same thread', async () => {
    const c = setup()
    await startSetup(c)
    await waitFor(() => expect(c.store.getState().messages[SETUP_THREAD_ID]?.at(-1)?.author).toBe('agent'))
    const again = await startSetup(c)
    expect(again).toMatchObject({ created: false, asked: true })
    expect(setupThreads(c)).toHaveLength(1)
    expect(kickoffs(c)).toHaveLength(2)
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

  it('a refused save shows in words and sends no message', async () => {
    const c = setup()
    c.failNextPatchWith('bad_frame', 'too many threads')
    renderWith(<AgentSettingsSection readOnly={false} />, c)
    await userEvent.click(await screen.findByRole('button', { name: 'Set up my agent' }))
    expect((await screen.findByRole('alert')).textContent).toContain("Your Mac didn't accept that: Too many threads")
    expect(kickoffs(c)).toHaveLength(0)
  })
})
