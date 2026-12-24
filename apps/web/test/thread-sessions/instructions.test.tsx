import { AGENTS_MD_FEATURE, Thread } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import { Instructions } from '../../src/features/thread-sessions/Instructions.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

it('clears a thread’s saved AGENTS.md when the owner saves an empty editor', async () => {
  const original = '# Do the checks first\n'
  const thread = Thread.parse({
    id: 'work',
    name: 'Work',
    kind: 'fixed',
    order: 2,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
    session_opts: { cwd: '/home/alex/work' },
  })
  const client = setup({ agentsMd: { files: { [thread.id]: original } } })
  client.store.setState((state) => ({
    config: state.config && { ...state.config, threads: [...state.config.threads, thread] },
    presence: { ...state.presence, features: [...(state.presence.features ?? []), AGENTS_MD_FEATURE] },
  }))
  renderWith(<Instructions thread={thread} />, client)

  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Edit instructions' }))
  const editor = (await screen.findByRole('textbox', { name: 'Instructions' })) as HTMLTextAreaElement
  expect(editor.value).toBe(original)
  await user.clear(editor)
  await user.click(screen.getByRole('button', { name: 'Save instructions' }))

  expect(await screen.findByText('Saved. This thread’s agent reads it next time it starts.')).toBeTruthy()
  expect(client.fakeAgentsMd.onMac(thread.id)).toBe('')
})
