// @vitest-environment jsdom
// #1532: a slash command the bridge refuses keeps the typed words in the box so the owner can fix them; one that works
// still empties it. Runs the real session controller against the fake client, answering the control frame by hand.
import { SessionInventory } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { fakeInventory } from '../../src/lib/fakeSession.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

function mount() {
  const client = setup()
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <Composer threadId="general" />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  // the Mac lists /mcp as a built-in typed into the session
  const inv = fakeInventory(new Date().toISOString())
  client.session.setInventory(
    SessionInventory.parse({
      ...inv,
      commands: [
        ...inv.commands,
        { name: 'mcp', description: 'Manage MCP servers', source: 'builtin', route: 'local_only' },
      ],
    }),
  )
  client.session.mute(true) // the answer is sent by the test
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  return { client, box }
}
const lastControl = (client: ReturnType<typeof setup>) =>
  client.sent.filter((f) => f.type === 'session.control').at(-1) as { control_id: string }

describe('a refused slash command (#1532)', () => {
  it('typed /mcp disable on a server that is not there: the refusal shows and the command stays in the box', async () => {
    const { client, box } = mount()
    await userEvent.type(box, '/mcp disable no-such-server')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(lastControl(client)).toBeTruthy())
    const text = 'The session has no MCP server called no-such-server.'
    client.emit('session.control.result', {
      control_id: lastControl(client).control_id,
      ok: false,
      text,
      at: new Date().toISOString(),
    })
    expect(await screen.findByText(text)).toBeTruthy()
    expect(box.value).toBe('/mcp disable no-such-server')
  })

  it('guard: a command that works still empties the box', async () => {
    const { client, box } = mount()
    await userEvent.type(box, '/mcp disable echo')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(lastControl(client)).toBeTruthy())
    client.emit('session.control.result', {
      control_id: lastControl(client).control_id,
      ok: true,
      text: 'echo is off now.',
      at: new Date().toISOString(),
    })
    expect(await screen.findByText('echo is off now.')).toBeTruthy()
    expect(box.value).toBe('')
  })
})
