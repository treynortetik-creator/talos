import { listSetupSpecs } from '@talos-app/integrations/catalog'
import { checkConfigPatch, SetupSpec, type SetupSpecT, verifyOwnerFrame } from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IntegrationsScreen, IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

describe('mail setup', () => {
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
    })
  })

  describe('IntegrationWizard', () => {
    it('connects with a masked secret and receives the first matching event', async () => {
      const client = setup()
      withCatalog(client, [spec()])
      renderWith(<IntegrationWizard onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: /Any app/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))
      await screen.findByText('URL')
      // secrets are masked until asked for
      expect(screen.queryByText(/whsec_/)).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Show' }))
      expect(screen.getByText(/whsec_/)).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Next' }))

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
    })

    it('rejects a script URL in the setup instructions', async () => {
      const client = setup()
      withCatalog(client, [
        spec({
          connect: [{ type: 'link', label: 'Evil', href_template: 'javascript:alert(1)' }],
        }),
      ])
      const { container } = renderWith(<IntegrationWizard integrationId="generic" onDone={() => {}} />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
      await screen.findByText(/Evil isn't available yet/)
      expect(container.querySelector('a[href^="javascript"]')).toBeNull()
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

    it('Disconnect asks first, then deletes', async () => {
      const { client } = await connected()
      const { IntegrationsHub } = await import('../../src/features/integrations/IntegrationsHub.tsx')
      renderWith(<IntegrationsHub />, client)
      await screen.findByRole('list', { name: 'Connected apps' })
      await userEvent.click(document.querySelector('[data-conn]') as HTMLElement)
      await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
      const dialog = await screen.findByRole('dialog')
      expect((await client.api.connections.list()).length).toBe(1)
      await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
      await waitFor(async () => expect(await client.api.connections.list()).toHaveLength(0))
    })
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
