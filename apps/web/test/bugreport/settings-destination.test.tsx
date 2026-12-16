// Settings > Bug reports says what the relay really does with a report: its own answer (GET /api/bug-reports/destination)
// wins over the synced config, which cannot know the relay's environment (the signing secret, a team inbox set at deploy).
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BugReportsSection } from '../../src/features/settings/BugReportsSection.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => cleanup())

function show(dest: unknown, host?: string) {
  const client = setup()
  if (host)
    client.store.setState((s) => ({ ...s, config: { ...(s.config as object), bug_webhook_host: host } as never }))
  if (dest instanceof Error) vi.spyOn(client.bugs, 'destination').mockRejectedValue(dest)
  else if (dest instanceof Promise) vi.spyOn(client.bugs, 'destination').mockReturnValue(dest as never)
  else vi.spyOn(client.bugs, 'destination').mockResolvedValue(dest as never)
  renderWith(<BugReportsSection readOnly={false} />, client)
  return () => screen.getByTestId('bug-webhook-state').textContent
}

describe('Settings > Bug reports, the state line', () => {
  it('claims nothing while the relay is being asked', () => {
    const state = show(new Promise(() => undefined))
    expect(state()).toBe('Checking where reports go…')
  })
  it('the Talos team, when the relay was deployed with the team inbox and no address of her own is set', async () => {
    const state = show({ to: 'team' })
    await waitFor(() => expect(state()).toMatch(/^New reports go to the Talos team, with the screenshot\./))
  })
  it('off, naming the saved address, when the relay does not send to it (no secret)', async () => {
    const state = show({ to: 'relay' }, 'hooks.example.com')
    await waitFor(() =>
      expect(state()).toMatch(/^Off: an address \(hooks\.example\.com\) is saved, but your Talos server does not send/),
    )
  })
  it('the host the relay sends to', async () => {
    const state = show({ to: 'webhook', host: 'hooks.example.com' }, 'hooks.example.com')
    await waitFor(() => expect(state()).toBe('New reports go to hooks.example.com.'))
  })
  it('an older relay that cannot say: what the synced config says, as before', async () => {
    const state = show(new Error('404'), 'hooks.example.com')
    await waitFor(() => expect(state()).toBe('New reports go to hooks.example.com.'))
  })
  it('does not claim reports go nowhere else when the destination lookup loses its connection', async () => {
    const state = show(new TypeError('Failed to fetch'))
    await waitFor(() => expect(state()).not.toBe('Checking where reports go…'))
    expect(state()).not.toContain('nowhere else')
    expect(state()).toMatch(/could not be verified/)
  })
})

it('keeps a newer webhook address typed while an earlier save is pending', async () => {
  const client = setup()
  const pending = Promise.withResolvers<void>()
  vi.spyOn(client, 'patchConfig').mockReturnValueOnce(pending.promise)
  renderWith(<BugReportsSection readOnly={false} />, client)
  const field = screen.getByRole('textbox') as HTMLInputElement
  fireEvent.change(field, { target: { value: 'https://hooks.example.com/one' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save address' }))
  expect(client.patchConfig).toHaveBeenCalledWith({ bug_webhook_url: 'https://hooks.example.com/one' })
  fireEvent.change(field, { target: { value: 'https://hooks.example.com/two' } })
  await act(async () => pending.resolve())
  expect(field.value).toBe('https://hooks.example.com/two')
})
