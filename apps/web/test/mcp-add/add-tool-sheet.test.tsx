// The "Add a tool" sheet through its real entry points: the button in the session panel's Tools tab, and the choices in a thread's
// tool list. Runs against the in-memory fake client, whose fake Mac keeps the list and refuses what the real one refuses.
// The sheet starts no sign-in: the Sign in button lives in the Tools tab (another branch). The sheet only says where it will show.
import { MCP_ADDED_FEATURE } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AddToolButton } from '../../src/features/mcp-add/AddToolButton.tsx'
import { McpAllow } from '../../src/features/thread-sessions/McpAllow.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

function mount(ui: React.ReactElement, o: { feature?: boolean; online?: boolean } = {}): FakeClient {
  const client = setup({})
  client.store.setState((s) => ({
    ...s,
    presence: {
      ...s.presence,
      bridge_online: o.online ?? true,
      features: [...(s.presence.features ?? []), ...(o.feature === false ? [] : [MCP_ADDED_FEATURE])],
    } as typeof s.presence,
  }))
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}
const open = async () => {
  await userEvent.click(screen.getByTestId('add-tool-button'))
  return await screen.findByTestId('add-tool-sheet')
}

describe('the sheet', () => {
  it('adds a web address tool: the name is worked out, the tool is listed, and no sign-in is started or promised', async () => {
    mount(<AddToolButton />)
    const sheet = await open()
    expect(await within(sheet).findByText('No tools added yet.')).toBeTruthy()
    await userEvent.type(within(sheet).getByLabelText('Web address'), 'https://tools.example.test/mcp')
    expect((within(sheet).getByLabelText('Name') as HTMLInputElement).value).toBe('example')
    await userEvent.clear(within(sheet).getByLabelText('Name'))
    await userEvent.type(within(sheet).getByLabelText('Name'), 'example-notes')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(sheet).getByTestId('add-tool-list').textContent).toContain('example-notes'))
    expect(within(sheet).getByTestId('add-tool-note').textContent).toBe(
      'Added example-notes. If it needs you to sign in, Sign in shows on the Tools tab.',
    )
    expect(within(sheet).getByTestId('add-tool-note').textContent).not.toMatch(/starts/i)
    // the fields are cleared for the next one
    expect((within(sheet).getByLabelText('Web address') as HTMLInputElement).value).toBe('')
  })

  it('adds a command tool with an environment value from More, and says nothing about a sign-in', async () => {
    const client = mount(<AddToolButton />)
    const sheet = await open()
    await userEvent.type(await within(sheet).findByLabelText('Command'), 'npx -y example-files-server')
    await userEvent.click(within(sheet).getByRole('button', { name: /More/ }))
    await userEvent.click(within(sheet).getByRole('button', { name: 'Add a row' }))
    await userEvent.type(within(sheet).getByLabelText('Environment values: Name'), 'EXAMPLE_KEY')
    await userEvent.type(within(sheet).getByLabelText('Environment values: Value'), 'a-made-up-value')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Add' }))
    await waitFor(() =>
      expect(within(sheet).getByTestId('add-tool-list').textContent).toContain('example-files-server'),
    )
    const held = (client.mcpAdded as unknown as { held: unknown[] }).held
    expect(held).toEqual([
      {
        name: 'example-files-server',
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'example-files-server'],
        env: { EXAMPLE_KEY: 'a-made-up-value' },
      },
    ])
    expect(within(sheet).getByTestId('add-tool-note').textContent).toBe('Added example-files-server.')
    // the value is typed into a password field and never shown in the list
    expect(within(sheet).getByTestId('add-tool-list').textContent).not.toContain('a-made-up-value')
  })

  it('says what is wrong and does not add: nothing typed is quiet, a bad address is told, Add stays off', async () => {
    mount(<AddToolButton />)
    const sheet = await open()
    expect(within(sheet).queryByTestId('add-tool-problem')).toBeNull()
    await userEvent.type(await within(sheet).findByLabelText('Web address'), 'tools.example.test')
    expect(within(sheet).getByTestId('add-tool-problem').textContent).toMatch(/starts with https/)
    expect((within(sheet).getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true)
    // the other field is off while this one is used
    expect((within(sheet).getByLabelText('Command') as HTMLInputElement).disabled).toBe(true)
  })

  it('removes an added tool', async () => {
    const client = mount(<AddToolButton />)
    await act(async () => {
      await client.mcpAdded?.add({
        name: 'example-notes',
        type: 'http',
        url: 'https://tools.example.test/mcp',
        headers: {},
      })
    })
    const sheet = await open()
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Remove example-notes' }))
    await waitFor(() => expect(within(sheet).getByText('No tools added yet.')).toBeTruthy())
    expect((client.mcpAdded as unknown as { held: unknown[] }).held).toEqual([])
    expect(within(sheet).getByTestId('add-tool-note').textContent).toBe('Removed example-notes.')
  })

  it('a Claude tool with a value left behind asks for it again, and adds only once it is typed', async () => {
    const client = mount(<AddToolButton />)
    const sheet = await open()
    await userEvent.click(await within(sheet).findByRole('button', { name: /Use tools you already set up in Claude/ }))
    const list = await within(sheet).findByTestId('add-tool-claude')
    await userEvent.click(within(list).getByRole('button', { name: 'Add example-written' }))
    const again = await within(sheet).findByTestId('add-tool-type-again')
    const add = within(again).getByRole('button', { name: 'Add' }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    expect((client.mcpAdded as unknown as { held: unknown[] }).held).toEqual([])
    await userEvent.type(within(again).getByLabelText('Authorization: type again'), 'typed-again')
    expect(add.disabled).toBe(false)
    await userEvent.click(add)
    await waitFor(() => expect(within(sheet).getByTestId('add-tool-list').textContent).toContain('example-written'))
    expect((client.mcpAdded as unknown as { held: unknown[] }).held).toEqual([
      {
        name: 'example-written',
        type: 'http',
        url: 'https://tools.example.test/written?api_key=example-not-real',
        headers: { Authorization: 'typed-again' },
      },
    ])
    expect(sheet.textContent).not.toContain('api_key')
    expect(sheet.textContent).not.toContain('typed-again')
  })

  describe('a Claude tool with a client id (#2121)', () => {
    const pickClient = async () => {
      const client = mount(<AddToolButton />)
      const sheet = await open()
      await userEvent.click(
        await within(sheet).findByRole('button', { name: /Use tools you already set up in Claude/ }),
      )
      const list = await within(sheet).findByTestId('add-tool-claude')
      await userEvent.click(within(list).getByRole('button', { name: 'Add example-client' }))
      const held = (client.mcpAdded as unknown as { held: unknown[] }).held
      return { client, sheet, list, held }
    }
    const url = 'https://tools.example.test/client'

    it('says a client secret may be needed and gives a place to type it, before anything is added', async () => {
      const { sheet, held } = await pickClient()
      const box = await within(sheet).findByTestId('add-tool-type-again')
      expect(held).toEqual([])
      expect(box.textContent).toContain('may also need a client secret')
      // no written value is left behind here, so it does not ask for one
      expect(box.textContent).not.toContain('Type the values Claude had written')
      const field = within(box).getByLabelText('Sign-in client secret') as HTMLInputElement
      expect(field.type).toBe('password')
      await userEvent.type(field, 'typed-secret')
      await userEvent.click(within(box).getByRole('button', { name: 'Add' }))
      await waitFor(() => expect(within(sheet).getByTestId('add-tool-list').textContent).toContain('example-client'))
      expect(held).toEqual([
        {
          name: 'example-client',
          type: 'http',
          url,
          headers: {},
          oauth: { client_id: 'example-client-id', client_secret: 'typed-secret' },
        },
      ])
      expect(sheet.textContent).not.toContain('typed-secret')
    })

    it('a secret that cannot be sent keeps Add off and says why', async () => {
      const { sheet, held } = await pickClient()
      const box = await within(sheet).findByTestId('add-tool-type-again')
      const field = within(box).getByLabelText('Sign-in client secret')
      for (const [bad, words] of [
        ['a\tb', /line break or another character/],
        ['x'.repeat(2001), /too long/],
      ] as const) {
        fireEvent.change(field, { target: { value: bad } })
        expect(within(box).getByRole('alert').textContent).toMatch(words)
        expect((within(box).getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true)
      }
      expect(held).toEqual([])
    })

    it('a secret typed for it never travels with another tool, and is gone when it is picked again', async () => {
      const { client, sheet, list } = await pickClient()
      const importTool = vi.spyOn(client.mcpAdded as NonNullable<typeof client.mcpAdded>, 'importTool')
      await userEvent.type(within(sheet).getByLabelText('Sign-in client secret'), 'typed-secret')
      await userEvent.click(within(list).getByRole('button', { name: 'Add example-written' }))
      const again = await within(sheet).findByTestId('add-tool-type-again')
      expect(within(again).queryByLabelText('Sign-in client secret')).toBeNull()
      await userEvent.type(within(again).getByLabelText('Authorization: type again'), 'typed-again')
      await userEvent.click(within(again).getByRole('button', { name: 'Add' }))
      await waitFor(() => expect(within(sheet).getByTestId('add-tool-list').textContent).toContain('example-written'))
      expect(JSON.stringify(importTool.mock.calls)).not.toContain('typed-secret')
      await userEvent.click(within(list).getByRole('button', { name: 'Add example-client' }))
      expect((within(sheet).getByLabelText('Sign-in client secret') as HTMLInputElement).value).toBe('')
    })
  })

  it('values typed for one Claude tool never travel with another', async () => {
    const client = mount(<AddToolButton />)
    const sent: unknown[] = []
    const fake = client.mcpAdded
    if (!fake) throw new Error('the fake client has no mcpAdded')
    const real = fake.importTool.bind(fake)
    fake.importTool = (name, values) => {
      sent.push({ name, values })
      return real(name, values)
    }
    const sheet = await open()
    await userEvent.click(await within(sheet).findByRole('button', { name: /Use tools you already set up in Claude/ }))
    const list = await within(sheet).findByTestId('add-tool-claude')
    await userEvent.click(within(list).getByRole('button', { name: 'Add example-written' }))
    const again = await within(sheet).findByTestId('add-tool-type-again')
    await userEvent.type(within(again).getByLabelText('Authorization: type again'), 'typed-for-written')
    await userEvent.click(within(list).getByRole('button', { name: 'Add example-linked' }))
    await waitFor(() => expect(within(sheet).getByTestId('add-tool-list').textContent).toContain('example-linked'))
    expect(sent).toEqual([{ name: 'example-linked', values: {} }])
  })
})

describe('a thread’s tool list', () => {
  const noop = async () => undefined
  it('offers the tools added from the app, and one tap puts one on the list', async () => {
    const client = mount(<McpAllow value={[]} locked={false} onChange={noop} />)
    await act(async () => {
      await client.mcpAdded?.add({
        name: 'example-notes',
        type: 'http',
        url: 'https://tools.example.test/mcp',
        headers: {},
      })
    })
    cleanup()
    const picked: Array<string[] | undefined> = []
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <McpAllow value={['github']} locked={false} onChange={async (n) => void picked.push(n)} />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const box = await screen.findByTestId('mcp-allow-added')
    await userEvent.click(within(box).getByRole('button', { name: 'Allow example-notes' }))
    expect(picked).toEqual([['github', 'example-notes']])
  })
})
