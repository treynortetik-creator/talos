import {
  MCP_ADDED_FEATURE,
  MCP_ADDED_WORDING,
  MCP_PASTED_TOO_LONG,
  MCP_PASTED_WIRE_MAX,
  MCP_SIGN_IN_FEATURE,
  type MessageT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AddToolButton } from '../../src/features/mcp-add/AddToolButton.tsx'
import {
  type Draft,
  draftProblem,
  emptyDraft,
  newVar,
  problemText,
  serverOf,
  withField,
} from '../../src/features/mcp-add/form-logic.ts'
import { onMcpSignInNote, startMcpSignIn } from '../../src/features/mcp-signin/index.ts'
import { McpAllow } from '../../src/features/thread-sessions/McpAllow.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketMcpAdded, toMcpAddedAnswer } from '../../src/lib/socketMcpAdded.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

// The "Add a tool" sheet through its real entry points: the button in the session panel's Tools tab, and the choices in a thread's
// tool list. Runs against the in-memory fake client, whose fake Mac keeps the list and refuses what the real one refuses.
// The sheet starts no sign-in: the Sign in button lives in the Tools tab (another branch). The sheet only says where it will show.
describe('add tool sheet', () => {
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
      expect(within(sheet).getByTestId('add-tool-note').textContent).toMatch(/^Added example-notes/)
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
      await userEvent.click(
        await within(sheet).findByRole('button', { name: /Use tools you already set up in Claude/ }),
      )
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
      await userEvent.click(
        await within(sheet).findByRole('button', { name: /Use tools you already set up in Claude/ }),
      )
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
})

// The "Add a tool" draft (features/mcp-add/form-logic.ts): what stops an add, the name that follows the field, and the tool a good draft makes.
describe('form logic', () => {
  const none = new Set<string>()
  const web = (over: Partial<Draft> = {}): Draft =>
    withField({ ...emptyDraft(), ...over }, { address: 'https://tools.example.test/mcp' })

  describe('what stops an add', () => {
    it('rows: a bad name, a repeated name (headers ignore case, environment names do not), and a value Claude did not give', () => {
      const row = (name: string, value = 'v', mustEnter = false) => ({ ...newVar(), name, value, mustEnter })
      expect(draftProblem({ ...web(), vars: [row('bad name')] }, none)).toMatchObject({
        field: 'variable',
        reason: 'name',
      })
      expect(draftProblem({ ...web(), vars: [row('X-Key'), row('x-key')] }, none)).toMatchObject({
        field: 'variable',
        reason: 'duplicate',
      })
      const env = withField(emptyDraft(), { command: 'npx x' })
      expect(draftProblem({ ...env, vars: [row('KEY'), row('key')] }, none)).toBeUndefined()
      expect(draftProblem({ ...web(), vars: [row('Authorization', '', true)] }, none)).toMatchObject({
        field: 'variable',
        reason: 'value',
      })
      expect(draftProblem({ ...web(), vars: [row('Authorization', 'typed again', true)] }, none)).toBeUndefined()
    })
  })

  describe('the tool a draft makes', () => {
    it('a client secret that could never reach Claude, or cannot be sent, is said before the add (#2121)', () => {
      const d = { ...web(), clientId: 'c1', clientSecret: 'shh' }
      const row = { ...newVar(), name: 'X-Key', value: 'v' }
      const cases: [Partial<typeof d>, RegExp][] = [
        [{ vars: [row] }, /headers/],
        [{ address: 'https://tools.example.test/mcp?key=v' }, /may hold a key/],
        [{ clientSecret: 'x'.repeat(2001) }, /too long/],
        [{ clientSecret: 'a\tb' }, /line break/],
      ]
      for (const [bad, words] of cases) {
        const p = draftProblem({ ...d, ...bad }, none)
        expect(p).toMatchObject({ field: 'clientSecret' })
        expect(problemText(p!)).toMatch(words)
      }
      // the same tool without a secret is fine
      expect(draftProblem({ ...d, clientSecret: '', vars: [row] }, none)).toBeUndefined()
    })
    it('a web address tool carries its headers and its sign-in client; a command tool its environment', () => {
      const h = {
        ...web({ name: 'example-notes', nameEdited: true }),
        vars: [{ ...newVar(), name: 'X-Key', value: 'v1' }],
        clientId: 'c1',
        clientSecret: 's1',
      }
      expect(serverOf(h)).toEqual({
        name: 'example-notes',
        type: 'http',
        url: 'https://tools.example.test/mcp',
        headers: { 'X-Key': 'v1' },
        oauth: { client_id: 'c1', client_secret: 's1' },
      })
      const c = {
        ...withField(emptyDraft(), { command: 'npx -y "example server"' }),
        vars: [{ ...newVar(), name: 'KEY', value: 'v2' }],
      }
      expect(serverOf(c)).toEqual({
        name: 'server',
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'example server'],
        env: { KEY: 'v2' },
      })
    })
    it('a header name must be a token and an environment name an identifier; a value may not hold a control character', () => {
      const withVar = (d: Draft, name: string, value = 'v'): Draft => ({ ...d, vars: [{ ...newVar(), name, value }] })
      expect(draftProblem(withVar(web(), 'X-Api-Key'), none)).toBeUndefined()
      for (const n of ['A B', 'A:B', 'A(B)', 'Ä', 'A/B'])
        expect(draftProblem(withVar(web(), n), none), n).toMatchObject({ field: 'variable', reason: 'name' })
      const cmd = withField(emptyDraft(), { command: 'npx -y example-files-server' })
      expect(draftProblem(withVar(cmd, 'EXAMPLE_KEY'), none)).toBeUndefined()
      for (const n of ['1KEY', 'A-B', 'A.B'])
        expect(draftProblem(withVar(cmd, n), none), n).toMatchObject({ field: 'variable', reason: 'name' })
      for (const v of ['a\nb', 'a\r\nX: 1', 'a\u0000b'])
        expect(draftProblem(withVar(web(), 'Authorization', v), none), JSON.stringify(v)).toMatchObject({
          field: 'variable',
          reason: 'chars',
        })
      expect(problemText({ field: 'variable', id: 0, reason: 'chars' })).toMatch(/line break/)
    })
  })
})

// The socket client for added tools (lib/socketMcpAdded.ts): the relay carries the Mac's answer and could write anything into it, so an
// answer that does not fit the schema, or an add the answer does not show, is refused and never shown as done.
describe('socket mcp added', () => {
  const base = {
    v: 1,
    id: '01JBF3V7Q8K2M4N6P8R0S2T46J',
    ts: '2026-12-14T10:00:00.000Z',
    type: 'mcp_added.result',
    request_id: '01JBF3V7Q8K2M4N6P8R0S2T46K',
  }
  const row = { name: 'example-notes', type: 'http', target: 'https://tools.example.test/mcp', has_secrets: false }
  const server = { name: 'example-notes', type: 'http', url: 'https://tools.example.test/mcp', headers: {} } as const

  describe('the answer', () => {
    it('a good answer comes through as rows; a refusal carries the Mac’s own words', () => {
      expect(toMcpAddedAnswer({ ...base, ok: true, servers: [row] })).toEqual({ servers: [row] })
      expect(toMcpAddedAnswer({ ...base, ok: false, servers: [], error: MCP_ADDED_WORDING.taken })).toEqual({
        servers: [],
        error: MCP_ADDED_WORDING.taken,
      })
      // not ok with no words is still not shown as fine
      expect(toMcpAddedAnswer({ ...base, ok: false, servers: [] }).error).toBeTruthy()
    })
    it('a forged answer is refused', () => {
      expect(() => toMcpAddedAnswer({ ...base, ok: true, servers: [{ ...row, type: 'carrier-pigeon' }] })).toThrow()
      expect(() => toMcpAddedAnswer({ ...base, ok: true })).toThrow()
      expect(() => toMcpAddedAnswer({ ...base, ok: true, servers: Array.from({ length: 51 }, () => row) })).toThrow()
    })
  })

  describe('the requests', () => {
    const rig = (answer: Record<string, unknown>) => {
      const sent: Record<string, unknown>[] = []
      return { sent, client: createSocketMcpAdded({ ask: async (f) => (sent.push(f), { ...base, ...answer }) }) }
    }
    it('sends one owner request per call, with the op and the tool', async () => {
      const { client, sent } = rig({ ok: true, servers: [row] })
      await client.add(server)
      await client.list()
      await client.candidates()
      expect(sent.map((f) => [f.type, f.op])).toEqual([
        ['mcp_added.request', 'add'],
        ['mcp_added.request', 'list'],
        ['mcp_added.request', 'candidates'],
      ])
      expect(sent[0]?.server).toEqual(server)
    })
    it('an import sends the name and only the values typed again, and is refused if the answer does not list the tool', async () => {
      const { client, sent } = rig({ ok: true, servers: [row] })
      await client.importTool('example-notes', { Authorization: 'typed-again' })
      await client.importTool('example-notes')
      expect(sent.map((f) => [f.op, f.name, f.values])).toEqual([
        ['import', 'example-notes', { Authorization: 'typed-again' }],
        ['import', 'example-notes', undefined],
      ])
      expect(sent.every((f) => !('server' in f))).toBe(true)
      await expect(rig({ ok: true, servers: [] }).client.importTool('example-notes')).rejects.toMatchObject({
        code: 'bad_frame',
      })
    })
    it('a client secret typed for an import travels in its own field, and only when there is one (#2121)', async () => {
      const { client, sent } = rig({ ok: true, servers: [row] })
      await client.importTool('example-notes', {}, 'typed-secret')
      await client.importTool('example-notes', {}, '')
      expect(sent[0]).toMatchObject({ op: 'import', name: 'example-notes', client_secret: 'typed-secret' })
      expect(sent[0]).not.toHaveProperty('values')
      expect(sent[1]).not.toHaveProperty('client_secret')
    })
    it('an add the answer does not show, and a remove it still shows, are refused', async () => {
      await expect(rig({ ok: true, servers: [] }).client.add(server)).rejects.toMatchObject({ code: 'bad_frame' })
      await expect(rig({ ok: true, servers: [row] }).client.remove('example-notes')).rejects.toMatchObject({
        code: 'bad_frame',
      })
      await expect(rig({ ok: true, servers: [] }).client.remove('example-notes')).resolves.toEqual({ servers: [] })
    })
  })
})

// The sign-in card a system row offers (features/mcp-signin): the row holds no address; the button sends the signed start, the reply's
// address is opened in a new tab and only then does the paste box show, and the paste box posts the signed complete frame (through the
// client). No real network, no real tab (window.open is a stub).
describe('card', () => {
  afterEach(cleanup)

  const PAGE = 'https://auth.example.com/authorize?client_id=x&state=abc'
  const row = (action: Record<string, unknown> = {}): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'system',
      kind: 'text',
      text: 'Sign in to docs',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-11-26T15:00:00.000Z',
      actions: [{ kind: 'mcp_signin', server: 'docs', ...action }],
    }) as MessageT

  type Start = () => Promise<{ ok: boolean; why?: string; url?: string }>
  function mount(opts: { listsFeature?: boolean; start?: Start; action?: Record<string, unknown> } = {}) {
    const client = setup({})
    client.store.setState((s) => ({
      ...s,
      presence: {
        ...s.presence,
        features: opts.listsFeature === false ? [] : [...(s.presence.features ?? []), MCP_SIGN_IN_FEATURE],
      },
    }))
    const start = vi.fn(opts.start ?? (async () => ({ ok: true, url: PAGE })))
    const complete = vi.fn(async () => ({ ok: true, status: 'connected' }))
    client.mcpSignIn = { start, complete }
    render(
      <MemoryRouter>
        <StorageProvider storage={createMemoryStorage()}>
          <ClientProvider client={client}>
            <MetaProvider store={createMetaStore()}>
              <MessageView
                message={row(opts.action)}
                cards={[]}
                inbox={[]}
                onOpenImage={() => {}}
                onOpenItem={() => {}}
              />
            </MetaProvider>
          </ClientProvider>
        </StorageProvider>
      </MemoryRouter>,
    )
    return { start, complete }
  }

  /** A tab the card opens: the page is put into it once the signed reply has the address. */
  function stubTab(blocked = false) {
    const tab = { opener: 'x' as unknown, location: { href: '' }, close: vi.fn() }
    const open = vi.spyOn(window, 'open').mockImplementation(() => (blocked ? null : (tab as unknown as Window)))
    return { tab, open }
  }
  afterEach(() => vi.restoreAllMocks())

  describe('the MCP sign-in card', () => {
    it('holds no address: a button that sends the signed start, and the page address appears only from its reply', async () => {
      const { tab } = stubTab()
      const { start, complete } = mount({ action: { host: 'mcp.example.com' } })
      expect(document.body.innerHTML).not.toContain('auth.example.com')
      expect(screen.getByTestId('mcp-signin-host').textContent).toBe('at mcp.example.com')
      expect(screen.queryByTestId('mcp-signin-paste')).toBeNull() // the box comes with the page
      expect(screen.getByTestId('mcp-signin-open').textContent).toBe('Sign in to docs')
      await userEvent.click(screen.getByTestId('mcp-signin-open'))
      await waitFor(() => expect(start).toHaveBeenCalledWith('docs'))
      await waitFor(() => expect(tab.location.href).toBe(PAGE))
      expect(tab.opener).toBeNull()
      expect(document.body.innerHTML).not.toContain('auth.example.com') // opened in the tab; never put in the page
      expect(screen.getByText('If the page ends on an error, copy the address and paste it here')).toBeTruthy()
      await userEvent.type(screen.getByTestId('mcp-signin-paste'), 'http://localhost:3118/cb?code=a&state=b')
      await userEvent.click(screen.getByTestId('mcp-signin-done'))
      await waitFor(() => expect(complete).toHaveBeenCalledWith('docs', 'http://localhost:3118/cb?code=a&state=b'))
      await waitFor(() =>
        expect(within(screen.getByTestId('mcp-signin-card')).getByRole('status').textContent).toBe(
          'Signed in to docs.',
        ),
      )
    })

    it('a browser that blocks the tab gets a link to the address from the reply, and nothing before it', async () => {
      stubTab(true)
      mount()
      expect(screen.queryByTestId('mcp-signin-link')).toBeNull()
      await userEvent.click(screen.getByTestId('mcp-signin-open'))
      const link = (await screen.findByTestId('mcp-signin-link')) as HTMLAnchorElement
      expect(link.getAttribute('href')).toBe(PAGE)
      expect(link.rel).toContain('noopener')
    })

    it('Done with the box empty sends no address (the page finished on this computer)', async () => {
      stubTab()
      const { complete } = mount()
      await userEvent.click(screen.getByTestId('mcp-signin-open'))
      await userEvent.click(await screen.findByTestId('mcp-signin-done'))
      await waitFor(() => expect(complete).toHaveBeenCalledWith('docs', undefined))
    })

    it('a pasted address over the limit is refused as too long: never cut, never sent, and still there to correct', async () => {
      stubTab()
      const { complete } = mount()
      await userEvent.click(screen.getByTestId('mcp-signin-open'))
      const box = (await screen.findByTestId('mcp-signin-paste')) as HTMLInputElement
      const head = 'http://localhost:3118/cb?state=b&code='
      const edge = head + 'x'.repeat(MCP_PASTED_WIRE_MAX - head.length)
      const long = `${edge}x`
      await userEvent.click(box)
      await userEvent.paste(long)
      await userEvent.click(screen.getByTestId('mcp-signin-done'))
      const note = () => within(screen.getByTestId('mcp-signin-card')).getByRole('status').textContent
      await waitFor(() => expect(note()).toBe(MCP_PASTED_TOO_LONG))
      expect(complete).not.toHaveBeenCalled()
      expect(box.value).toBe(long)
      // the right address goes through on the same card; one at the limit is sent whole, and spaces around it do not count
      await userEvent.clear(box)
      await userEvent.paste(`  ${edge}  `)
      await userEvent.click(screen.getByTestId('mcp-signin-done'))
      await waitFor(() => expect(complete).toHaveBeenCalledWith('docs', edge))
      await waitFor(() => expect(note()).toBe('Signed in to docs.'))
    })

    it('a start that fails shows its words on this card, and opens nothing', async () => {
      const { tab } = stubTab()
      mount({ start: async () => ({ ok: false, why: 'The session has no MCP server called docs.' }) })
      await userEvent.click(screen.getByTestId('mcp-signin-open'))
      await waitFor(() =>
        expect(within(screen.getByTestId('mcp-signin-card')).getByRole('status').textContent).toBe(
          'The session has no MCP server called docs.',
        ),
      )
      expect(tab.close).toHaveBeenCalled()
      expect(screen.queryByTestId('mcp-signin-paste')).toBeNull()
    })

    it("a thread's note says to sign in from the agent, by its name, and its tap is the start for Main (one argument: no thread)", async () => {
      stubTab()
      const { start } = mount({ action: { thread: 'trip' } })
      expect(screen.getByTestId('mcp-signin-from-main').textContent).toContain('/mcp reconnect docs')
      expect(screen.getByTestId('mcp-signin-open').textContent).toBe('Sign in from Talos')
      await userEvent.click(screen.getByTestId('mcp-signin-open'))
      await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
      expect(start.mock.calls[0]).toEqual(['docs'])
    })

    it('startMcpSignIn sends the start for the bound client and returns the reply (with its address), and says why when the Mac cannot', async () => {
      const { start } = mount()
      await expect(startMcpSignIn('docs')).resolves.toEqual({ ok: true, why: '', url: PAGE })
      expect(start).toHaveBeenCalledWith('docs')
      cleanup()
      const notes: string[] = []
      const off = onMcpSignInNote((n) => notes.push(`${n.ok}:${n.why}`))
      const m = mount({ listsFeature: false })
      await expect(startMcpSignIn('docs')).resolves.toMatchObject({ ok: false })
      expect(m.start).not.toHaveBeenCalled()
      expect(notes).toEqual(['false:Your computer needs the latest Talos update before it can sign in to a server.'])
      off()
    })
  })
})
