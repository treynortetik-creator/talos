import { listSetupSpecs } from '@talos-app/integrations/catalog'
import { checkConfigPatch, SetupSpec, type SetupSpecT, verifyOwnerFrame } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionDetail, IntegrationsScreen, IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

describe('mail setup', () => {
  it('offers connectors for work mail without creating a connection', async () => {
    const client = setup()
    client.api.catalog = async () => listSetupSpecs()
    const create = vi.spyOn(client.api.connections, 'create')
    renderWith(<IntegrationWizard integrationId="gmail_work" onDone={() => {}} />, client)
    const link = await screen.findByRole('link', { name: /work mail/ })
    expect(link.getAttribute('href')).toBe('https://claude.ai/settings/connectors')
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps the search and forward label in a legacy script', async () => {
    const client = setup()
    const mail = listSetupSpecs().find((s) => s.id === 'gmail') as SetupSpecT
    client.api.catalog = async () => [
      { ...mail, retired: '', connect: [...mail.connect, { type: 'script', template_id: 'gmail' }] },
    ]
    const create = client.api.connections.create.bind(client.api.connections)
    client.api.connections.create = async (body) => ({
      ...(await create(body)),
      hook_url: 'https://relay.example.com/hook/gmail/cn_aaaaaaaaaaaaaaaaaaaaaa',
      claim_code: 'cc_abcdefghijklmnopqrstuv',
    })
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    renderWith(<IntegrationWizard integrationId="gmail" onDone={() => {}} />, client)
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    const copy = await screen.findByRole('button', { name: 'Copy script' })
    fireEvent.change(screen.getByLabelText('Gmail search (optional)'), { target: { value: ' in:inbox label:Shop ' } })
    fireEvent.change(screen.getByLabelText('Forward label (optional)'), { target: { value: "Team's mail" } })
    await user.click(copy)
    const script = String(write.mock.calls.at(-1)?.[0])
    expect(script).toContain("QUERY: 'in:inbox label:Shop',")
    expect(script).toContain("FORWARD_LABEL: 'Team\\'s mail',")
  })

  describe('Going back from the test screen', () => {
    it('keeps the plain fields of an integration, never its secret', async () => {
      const client = setup()
      // Jira has both kinds of field; as a personal card, so the work switch is not in the way
      client.api.catalog = async () => listSetupSpecs().map((s) => ({ ...s, category: 'personal' as const }))
      client.api.connections.credentials = async () => ({ ok: true })
      const user = userEvent.setup()
      renderWith(<IntegrationWizard integrationId="jira" onDone={() => {}} />, client)
      await user.click(await screen.findByRole('button', { name: 'Next' }))
      const field = (key: string) => document.getElementById(`field-${key}`) as HTMLInputElement
      await waitFor(() => expect(field('email')).toBeTruthy())
      fireEvent.change(field('site'), { target: { value: 'example.atlassian.net' } })
      fireEvent.change(field('email'), { target: { value: 'me@example.com' } })
      fireEvent.change(field('token'), { target: { value: 'not-a-real-token' } })
      await user.click(screen.getByRole('button', { name: 'Save and continue' }))
      await user.click(await screen.findByRole('button', { name: 'Next' }))
      await user.click(await screen.findByRole('button', { name: 'Back' }))
      await waitFor(() => expect(field('email')).toBeTruthy())
      expect(field('site').value).toBe('example.atlassian.net')
      expect(field('email').value).toBe('me@example.com')
      expect(field('token').value).toBe('')
    })
  })
})

describe('integrations', () => {
  afterEach(() => {
    vi.useRealTimers()
    setPlatform(webPlatform)
  })

  const spec = (over: Partial<SetupSpecT> = {}): SetupSpecT =>
    SetupSpec.parse({
      id: 'generic',
      name: 'Any app',
      category: 'personal',
      icon: 'webhook',
      blurb: 'Anything that can send a webhook.',
      default_thread: 'inbox',
      filters: [{ key: 'important', label: 'Only important', default: true }],
      connect: [
        { type: 'text', md: '**1.** Add a webhook step.\n\nUse `POST`.' },
        { type: 'copy', label: 'URL', value_template: '{{HOOK_URL}}', secret: false },
        { type: 'copy', label: 'Secret', value_template: '{{SECRET}}', secret: true },
        { type: 'link', label: 'Open docs', href_template: 'https://example.com/docs' },
      ],
      test_hint: 'Send a test request.',
      ...over,
    })

  function withCatalog(client: ReturnType<typeof setup>, specs: SetupSpecT[]) {
    client.api.catalog = async () => specs
  }

  describe('integrations list and work gate', () => {
    it('enabling a work integration sends a signed config.patch touching work.enabled, with no passkey', async () => {
      const client = setup()
      renderWith(<IntegrationsScreen />, client)
      await userEvent.click(await screen.findByRole('button', { name: /Slack/ }))
      const dialog = await screen.findByRole('dialog')
      expect(dialog.textContent).toMatch(/pass through your Talos server/)
      expect(dialog.textContent).toMatch(/Passthrough/)
      expect(dialog.textContent).toMatch(/keeps it, up to 7 days/)
      expect(dialog.textContent).not.toMatch(/after an hour/)
      expect(client.sent).toHaveLength(0)
      await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }))
      await waitFor(() => expect(client.store.getState().config?.work.enabled).toContain('slack'))
      const frame = client.sent.at(-1) as Record<string, unknown>
      expect(frame.type).toBe('config.patch')
      expect(frame.patch).toEqual({ work: { enabled: ['slack'] } })
      expect(frame.base_rev).toBe(client.store.getState().config ? (client.store.getState().config?.rev ?? 0) - 1 : -1)
      expect(frame).not.toHaveProperty('stepup_token')
      expect(checkConfigPatch(frame.patch).ok).toBe(true)
      expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
      // the tile is unlocked now
      await waitFor(() =>
        expect(document.querySelector('[data-tile="slack"]')?.getAttribute('data-locked')).toBe('false'),
      )
    })

    it('a refused change changes nothing', async () => {
      const client = setup()
      client.failNextPatchWith('internal')
      renderWith(<IntegrationsScreen />, client)
      await userEvent.click(await screen.findByRole('button', { name: /Slack/ }))
      await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/Nothing was changed/)
      expect(client.sent).toHaveLength(0)
      expect(client.store.getState().config?.work.enabled).toEqual([])
    })

    it('turning a work integration off sends the list without it', async () => {
      const client = setup()
      client.store.setState((s) =>
        s.config ? { ...s, config: { ...s.config, work: { ...s.config.work, enabled: ['slack'] } } } : s,
      )
      const { WorkEnableDialog } = await import('../../src/features/integrations/WorkEnable.tsx')
      const slackSpec = listSetupSpecs().find((x) => x.id === 'slack')
      if (!slackSpec) throw new Error('slack missing from the catalog')
      renderWith(<WorkEnableDialog spec={slackSpec} mode="disable" readOnly={false} onClose={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }))
      await waitFor(() => expect(client.store.getState().config?.work.enabled).toEqual([]))
      expect((client.sent.at(-1) as Record<string, unknown>).patch).toEqual({ work: { enabled: [] } })
    })
  })

  describe('IntegrationWizard', () => {
    it('walks all 5 screens for a spec-driven integration', async () => {
      const client = setup()
      withCatalog(client, [spec()])
      renderWith(<IntegrationWizard onDone={() => {}} />, client)
      expect(await screen.findByText('Step 1 of 5')).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: /Any app/ }))

      expect(screen.getByText('Step 2 of 5')).toBeTruthy()
      expect(
        screen.getByRole('checkbox', { name: 'Only important' }).hasAttribute('checked') ||
          (screen.getByRole('checkbox', { name: 'Only important' }) as HTMLInputElement).checked,
      ).toBe(true)
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))

      expect(await screen.findByText('Step 3 of 5')).toBeTruthy()
      await screen.findByText('URL')
      expect(screen.getByText(/https:\/\/relay\.example\.com\/hook\/generic\/cn_/)).toBeTruthy()
      expect(screen.getByText('1.').tagName).toBe('STRONG')
      expect(screen.getByRole('link', { name: /Open docs/ }).getAttribute('href')).toBe('https://example.com/docs')
      // secrets are masked until asked for
      expect(screen.queryByText(/whsec_/)).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Show' }))
      expect(screen.getByText(/whsec_/)).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByText('Step 4 of 5')).toBeTruthy()
      expect(screen.getByText('Waiting for the first event…')).toBeTruthy()
      const conn = (await client.api.connections.list())[0]
      expect(conn?.filters).toEqual({ important: true })
      act(() => {
        client.store.setState((s) => ({
          ...s,
          inbox: [
            makeItem({ connection: conn?.id ?? '', title: 'Hello from the app', ts: new Date().toISOString() }),
            ...s.inbox,
          ],
        }))
      })
      expect((await screen.findByTestId('first-event')).textContent).toBe('Hello from the app')
      await userEvent.click(screen.getByRole('button', { name: 'Looks right' }))

      expect(await screen.findByText('Step 5 of 5')).toBeTruthy()
      expect(screen.getByTestId('conn-status').textContent).toMatch(
        /Any app · connected · No events yet · 0 kept \/ 0 received today/,
      )
    })

    it('shows what the relay says about a key; leaving after one was saved keeps the connection', async () => {
      const client = setup()
      withCatalog(client, [spec({ connect: [{ type: 'field', key: 'token', label: 'Token', secret: true }] })])
      const del = vi.spyOn(client.api.connections, 'delete')
      let answer = { ok: true, detail: 'Not checked yet.' }
      client.api.connections.credentials = async () => answer
      const view = renderWith(<IntegrationWizard integrationId="generic" onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
      await userEvent.type(await screen.findByLabelText('Token'), 'abc')
      await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
      expect((await screen.findByRole('status')).textContent).toBe('Saved. Not checked yet.')
      expect(screen.getByRole('button', { name: 'Next' })).toBeTruthy()
      // another key is refused: the saved one is still there
      answer = { ok: false, detail: 'Slack said invalid_auth' }
      await userEvent.type(screen.getByLabelText('Token'), 'd')
      await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
      expect((await screen.findByRole('alert')).textContent).toBe('Slack said invalid_auth')
      view.unmount()
      expect(del).not.toHaveBeenCalled()
    })

    it('drops a javascript: link and says it is unavailable; steps without data say "not available yet"', async () => {
      const client = setup()
      withCatalog(client, [
        spec({
          connect: [
            { type: 'link', label: 'Evil', href_template: 'javascript:alert(1)' },
            { type: 'copy', label: 'Claim', value_template: '{{CLAIM_CODE}}', secret: false },
            { type: 'script', template_id: 'gmail' },
          ],
        }),
      ])
      const { container } = renderWith(<IntegrationWizard integrationId="generic" onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
      await screen.findByText(/Evil isn't available yet/)
      expect(container.querySelector('a[href^="javascript"]')).toBeNull()
      expect(screen.getByText(/Claim: not available yet/)).toBeTruthy()
      expect(screen.getByText(/setup script isn't available yet/)).toBeTruthy()
    })
  })

  describe('ConnectionDetail', () => {
    async function connected(over: Partial<SetupSpecT> = {}) {
      const client = setup()
      withCatalog(client, [spec(over)])
      const created = await client.api.connections.create({
        integration: 'generic',
        name: 'Any app',
        filters: { important: true },
      })
      return { client, created }
    }

    it('Edit filters saves the changed filters', async () => {
      const { client, created } = await connected()
      renderWith(<ConnectionDetail connectionId={created.id} />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Edit filters' }))
      await userEvent.click(screen.getByRole('checkbox', { name: 'Only important' }))
      await userEvent.click(screen.getByRole('button', { name: 'Save filters' }))
      await waitFor(async () =>
        expect((await client.api.connections.get(created.id)).filters).toEqual({ important: false }),
      )
    })

    it('Rotate secret shows the new secret once, with the 24-hour note', async () => {
      const { client, created } = await connected()
      renderWith(<ConnectionDetail connectionId={created.id} />, client)
      expect((await screen.findByRole('link', { name: 'Manage connection keys' })).getAttribute('href')).toBe(
        '/settings/advanced?section=connection-keys',
      )
      cleanup()
      const { ConnectionKeys } = await import('../../src/features/integrations/ConnectionPanel.tsx')
      renderWith(<ConnectionKeys />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Rotate secret' }))
      expect((await screen.findByTestId('rotated-secret')).textContent).toMatch(/^whsec_/)
      expect(screen.getByText(/old one keeps working for 24 hours/)).toBeTruthy()
    })

    it('Disconnect asks first, then deletes', async () => {
      const { client, created } = await connected()
      const { IntegrationsHub } = await import('../../src/features/integrations/IntegrationsHub.tsx')
      renderWith(<IntegrationsHub />, client)
      await screen.findByRole('list', { name: 'Connected apps' })
      await userEvent.click(document.querySelector('[data-conn]') as HTMLElement)
      await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
      const dialog = await screen.findByRole('dialog')
      expect((await client.api.connections.list()).length).toBe(1)
      await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
      await waitFor(async () => expect(await client.api.connections.list()).toHaveLength(0))
      expect(created.id).toMatch(/^cn_/)
    })
  })
})

// The Linear step's id box says "Leave empty to use the account the API key belongs to". After Back the typed id is still
// there to be seen; a box emptied by hand must reach the relay as blank, or the id typed earlier silently stays (#2277).
describe('linear user id', () => {
  const KEY = `lin_api_${'a'.repeat(24)}`
  const button = (name: string) => screen.findByRole('button', { name })

  async function openStep3() {
    const client = setup()
    const creds = vi.spyOn(client.api.connections, 'credentials')
    renderWith(<IntegrationWizard integrationId="linear" onDone={() => {}} />, client)
    await userEvent.click(await button('Next'))
    const save = async (id: string | null) => {
      await userEvent.type(await screen.findByLabelText('API key'), KEY)
      if (id) await userEvent.type(screen.getByLabelText('Your Linear user id'), id)
      const before = creds.mock.calls.length
      await userEvent.click(await button('Save and continue'))
      await waitFor(() => expect(creds).toHaveBeenCalledTimes(before + 1))
      await screen.findByText('Saved.')
      return creds.mock.calls[before]?.[1]
    }
    return { save }
  }

  it.each([
    ['Back', ['Back']],
    ['Back twice and Next', ['Back', 'Back', 'Next']],
  ])('a wrong id is still shown and is taken back by emptying the box after %s', async (_name, clicks) => {
    const { save } = await openStep3()
    expect(await save('sam@example.com')).toEqual({ api_key: KEY, user_id: 'sam@example.com' })
    await userEvent.click(await button('Next'))
    await screen.findByText('Step 4 of 5')
    for (const name of clicks) await userEvent.click(await button(name))
    const box = (await screen.findByLabelText('Your Linear user id')) as HTMLInputElement
    expect(box.value).toBe('sam@example.com')
    await userEvent.clear(box)
    expect(await save(null)).toEqual({ api_key: KEY, user_id: '' })
  })
})

// The Slack wizard's "Whose messages?" choice: the owner's messages (as before) or an agent's bot, with the bot's words,
describe('slack bot wizard', () => {
  const SECRET = '0123456789abcdef0123456789abcdef'

  function slackOn() {
    const client = setup()
    client.store.setState((s) =>
      s.config
        ? {
            ...s,
            config: {
              ...s.config,
              agent: { ...s.config.agent, name: 'Ari' },
              work: { ...s.config.work, enabled: ['slack'] },
            },
          }
        : s,
    )
    return client
  }

  describe('Slack wizard: whose messages', () => {
    it('switching before a secret is saved replaces the draft; after it is saved the choice is locked', async () => {
      const client = slackOn()
      const del = vi.spyOn(client.api.connections, 'delete')
      const create = vi.spyOn(client.api.connections, 'create')
      renderWith(<IntegrationWizard integrationId="slack" onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Next' })) // a draft for "My messages"
      await screen.findByText('Step 3 of 5')
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
      await userEvent.click(screen.getByRole('button', { name: 'Back' }))
      await userEvent.click(screen.getByRole('button', { name: "An agent's bot" }))
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))
      await screen.findByText('Step 3 of 5')
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
      expect(del).toHaveBeenCalledTimes(1) // only the secret-less draft
      expect(create.mock.calls[1]?.[0]).toMatchObject({ fields: { identity: 'bot' } })
      expect(await client.api.connections.list()).toHaveLength(1)
      // save the Signing Secret: from now on the choice is fixed
      await userEvent.type(screen.getByLabelText('Signing Secret'), SECRET)
      await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
      await screen.findByText('Saved.')
      await userEvent.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByRole('button', { name: 'My messages' }).hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: "An agent's bot" }).hasAttribute('disabled')).toBe(true)
      expect(
        screen.getByText(
          "This connection listens to an agent's bot. To listen to the other, add a second Slack connection.",
        ),
      ).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))
      await screen.findByText('Step 3 of 5')
      expect(del).toHaveBeenCalledTimes(1) // nothing more was deleted
    })

    it('closing the wizard after the secret was sent keeps the connection; before, the draft goes', async () => {
      const client = slackOn()
      const del = vi.spyOn(client.api.connections, 'delete')
      const view = renderWith(<IntegrationWizard integrationId="slack" onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: "An agent's bot" }))
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))
      await userEvent.type(await screen.findByLabelText('Signing Secret'), SECRET)
      await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
      await screen.findByText('Saved.')
      await userEvent.click(screen.getByRole('button', { name: 'Back' }))
      view.unmount()
      await new Promise((r) => setTimeout(r, 20))
      expect(del).not.toHaveBeenCalled()
      expect(await client.api.connections.list()).toHaveLength(1)
    })

    it('a secret sent whose answer was lost still locks the choice', async () => {
      const client = slackOn()
      client.api.connections.credentials = vi.fn(async () => {
        throw new Error('network')
      }) as never
      const del = vi.spyOn(client.api.connections, 'delete')
      renderWith(<IntegrationWizard integrationId="slack" onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: "An agent's bot" }))
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))
      await userEvent.type(await screen.findByLabelText('Signing Secret'), SECRET)
      await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
      await screen.findByText('Those did not work.')
      await userEvent.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByRole('button', { name: 'My messages' }).hasAttribute('disabled')).toBe(true)
      expect(del).not.toHaveBeenCalled()
    })
  })
})

// #1812 part 2b: the "Reply as the bot" row on a Slack bot connection's page: the status words from `slack_reply` (written by the bridge
// only; no key, no row), where to set the token up (never a command on a Mac), and the owner's switch "Let my agent reply in Slack
// without asking" (an ordinary owner-signed config.patch).
describe('slack reply row', () => {
  afterEach(() => cleanup())

  type Status = 'none' | 'set' | 'invalid'
  async function rig(
    o: {
      identity?: 'bot' | 'owner'
      reply?: Record<string, { name: string; status: Status }> | 'absent'
      status?: Status
      host?: 'host/mac' | 'host/linux' | 'host/windows' | null
      auto?: boolean
    } = {},
  ) {
    const client = setup()
    const created = await client.api.connections.create({
      integration: 'slack',
      name: o.identity === 'owner' ? 'Slack' : "Slack (agent's bot)",
      filters: {},
      fields: { identity: o.identity ?? 'bot' },
    } as never)
    client.store.setState((s) => ({
      ...s,
      presence: { ...s.presence, features: o.host === null ? [] : [o.host ?? 'host/linux'] },
      ...(s.config
        ? {
            config: {
              ...s.config,
              ...(o.reply === 'absent'
                ? {}
                : { slack_reply: o.reply ?? { [created.id]: { name: created.name, status: o.status ?? 'set' } } }),
              ...(o.auto ? { slack_auto_reply: { [created.id]: true } } : {}),
            },
          }
        : {}),
    }))
    renderWith(<ConnectionDetail connectionId={created.id} />, client)
    await screen.findByTestId('conn-status')
    return { client, id: created.id }
  }

  describe('status words and where to set the token up', () => {
    it('set: the sentence follows the switch, so it never says a card is asked for when none is', async () => {
      await rig({ status: 'set', auto: true })
      const on = screen.getByTestId('slack-reply-row').textContent ?? ''
      expect(on).toContain('replies go out without a card')
      expect(on).not.toContain('approve each reply on a card')
      cleanup()
      await rig({ status: 'set' })
      expect(screen.getByTestId('slack-reply-row').textContent).toContain('you approve each reply on a card')
    })
  })

  describe('the switch', () => {
    const SWITCH = /Let my agent reply in Slack without asking/

    it('turning it on is one signed config.patch of that connection, no passkey; turning it off sends null', async () => {
      const { client, id } = await rig()
      const sw = within(screen.getByTestId('slack-reply-row')).getByRole('switch', { name: SWITCH })
      fireEvent.click(sw)
      await waitFor(() => expect(client.store.getState().config?.slack_auto_reply?.[id]).toBe(true))
      expect(client.sent.at(-1)).toMatchObject({ type: 'config.patch', patch: { slack_auto_reply: { [id]: true } } })
      expect(client.sent.at(-1)).not.toHaveProperty('stepup_token')
      await waitFor(() =>
        expect(
          within(screen.getByTestId('slack-reply-row'))
            .getByRole('switch', { name: SWITCH })
            .getAttribute('aria-checked'),
        ).toBe('true'),
      )
      fireEvent.click(within(screen.getByTestId('slack-reply-row')).getByRole('switch', { name: SWITCH }))
      await waitFor(() => expect(client.store.getState().config?.slack_auto_reply?.[id]).toBeUndefined())
      expect(client.sent.at(-1)).toMatchObject({ patch: { slack_auto_reply: { [id]: null } } })
    })
  })
})
