// The Gmail setup screen asks for a search and a forward label: the script the owner copies must carry them.
import { listSetupSpecs } from '@talos-app/integrations/catalog'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

async function openSetup() {
  const client = setup()
  // Gmail on a work account is the one that still sets up with a script (a personal one is retired); as a personal card, the work switch is not in the way
  client.api.catalog = async () => listSetupSpecs().map((s) => ({ ...s, category: 'personal' as const }))
  const create = client.api.connections.create.bind(client.api.connections)
  client.api.connections.create = async (body) => ({
    ...(await create(body)),
    hook_url: 'https://relay.example.com/hook/gmail/cn_aaaaaaaaaaaaaaaaaaaaaa',
    claim_code: 'cc_abcdefghijklmnopqrstuv',
  })
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  renderWith(<IntegrationWizard integrationId="gmail_work" onDone={() => {}} />, client)
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  const copy = async () => {
    await user.click(await screen.findByRole('button', { name: /^(Copy script|Copied)$/ }))
    return String(write.mock.calls.at(-1)?.[0])
  }
  await screen.findByRole('button', { name: 'Copy script' })
  return { copy, user }
}

describe('Gmail setup: the copied script', () => {
  it('carries the search and the forward label the owner typed', async () => {
    const { copy } = await openSetup()
    fireEvent.change(screen.getByLabelText('Gmail search (optional)'), { target: { value: ' in:inbox label:Shop ' } })
    fireEvent.change(screen.getByLabelText('Forward label (optional)'), { target: { value: "Bo's mail" } })
    const script = await copy()
    expect(script).toContain("QUERY: 'in:inbox label:Shop',")
    expect(script).toContain("FORWARD_LABEL: 'Bo\\'s mail',")
  })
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
