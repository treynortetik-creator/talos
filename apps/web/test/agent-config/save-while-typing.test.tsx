// #860: a name typed while a save is pending must survive the save's acknowledgement.
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { AgentSettingsSection } from '../../src/features/agent-config/AgentSettingsSection.tsx'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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
