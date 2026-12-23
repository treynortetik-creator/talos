// The Slack wizard's "Whose messages?" choice: the owner's messages (as before) or an agent's bot, with the bot's words,
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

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
  it('step 3 for the bot: two ways, an app you already have first, then the Signing Secret', async () => {
    const client = slackOn()
    renderWith(<IntegrationWizard integrationId="slack" onDone={() => {}} />, client)
    await userEvent.click(await screen.findByRole('button', { name: "An agent's bot" }))
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 3 of 5')
    await waitFor(() => expect(screen.queryByText('Setting up…')).toBeNull())
    expect(screen.queryByText(/\{agent\}/)).toBeNull()
    expect(screen.getByText(/The bot only hears public channels it has been added to\./)).toBeTruthy()
    expect(
      within(document.querySelector('details') as HTMLElement).getByText(/5\. Add the bot to channels/),
    ).toBeTruthy()
    expect(within(document.querySelector('details') as HTMLElement).getByText('chat:write')).toBeTruthy()
    const ways = [...document.querySelectorAll('details')]
    expect(ways.map((d) => d.querySelector('summary')?.textContent)).toEqual([
      'Add to a bot app you already have',
      'Create a new bot app',
    ])
    const existing = ways[0] as HTMLElement
    expect(within(existing).getByText(/An app has one Request URL for all its events\./)).toBeTruthy()
    expect(within(existing).getByText(/https:\/\/relay\.example\.com\/hook\/slack\/cn_/)).toBeTruthy()
    for (const code of [
      'message.im',
      'message.mpim',
      'message.channels',
      'im:history',
      'mpim:history',
      'channels:history',
    ])
      expect(within(existing).getByText(code)).toBeTruthy()
    expect(within(existing).getByText(/Messages Tab/)).toBeTruthy()
    // the new app's manifest: bot scopes and events, a Messages tab people can write in, no user scopes
    const href =
      within(ways[1] as HTMLElement)
        .getByRole('link', { name: /Open Slack/ })
        .getAttribute('href') ?? ''
    const manifest = JSON.parse(decodeURIComponent(href.split('manifest_json=')[1] ?? ''))
    expect(manifest.oauth_config.scopes).toEqual({
      bot: ['im:history', 'mpim:history', 'channels:history', 'chat:write'],
    })
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(['message.im', 'message.mpim', 'message.channels'])
    expect(manifest.settings.event_subscriptions.user_events).toBeUndefined()
    expect(manifest.features.app_home).toMatchObject({
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    })
    expect(manifest.settings.socket_mode_enabled).toBe(false)
    // one Signing Secret field, outside both ways
    const field = screen.getByLabelText('Signing Secret')
    expect(ways.some((d) => d.contains(field))).toBe(false)
  })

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
