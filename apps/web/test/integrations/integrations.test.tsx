import { listSetupSpecs } from '@talos-app/integrations/catalog'
import { checkConfigPatch, SetupSpec, type SetupSpecT, verifyOwnerFrame } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionDetail, IntegrationsScreen, IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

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

  it('shows relay-side credential errors', async () => {
    const client = setup()
    withCatalog(client, [spec({ connect: [{ type: 'field', key: 'token', label: 'Token', secret: true }] })])
    client.api.connections.credentials = async () => ({ ok: false, detail: 'Slack said invalid_auth' })
    renderWith(<IntegrationWizard integrationId="generic" onDone={() => {}} />, client)
    await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
    await userEvent.type(await screen.findByLabelText('Token'), 'abc')
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Slack said invalid_auth')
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
