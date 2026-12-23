// Settings -> Approvals -> Saved keys (SavedKeysSection.tsx, #2464): the plain name, the agent and the day; "Where exactly?"; Replace opens
// the same hidden field; Delete removes the file and the row, with its note beside it. Never the value. Hidden where the relay does not
// carry the private card's frames.
import { SECRET_CARD_FEATURE, SECRET_WORDING } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { SAVED_KEYS_EMPTY, SavedKeysSection } from '../../src/features/settings/SavedKeysSection.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { armed } from '../helpers/arm.ts'

afterEach(() => cleanup())

async function mount(o: { relay?: boolean; saved?: boolean } = {}) {
  const client: FakeClient = createFakeClient()
  if (o.saved !== false) {
    const card = await client.secret.raise()
    await client.secret.give(
      { cardId: card.id, name: 'WEATHER_API_KEY', agent: 'General', pub: (card.payload as { pub: string }).pub },
      'fake-first-value',
    )
  }
  if (o.relay === false)
    client.store.setState((s) => ({ ...s, relayFeatures: s.relayFeatures.filter((f) => f !== SECRET_CARD_FEATURE) }))
  render(
    <ClientProvider client={client}>
      <SavedKeysSection />
    </ClientProvider>,
  )
  return client
}

describe('Settings: Saved keys', () => {
  it('lists the plain name, the agent and the day, never the value', async () => {
    await mount()
    const row = await screen.findByText('Weather key')
    const li = row.closest('li') as HTMLElement
    expect(li.textContent).toMatch(/General · Saved [A-Z][a-z]+ \d+/)
    expect(document.body.textContent).not.toContain('fake-first-value')
  })

  it('"Where exactly?" shows the real name and the file', async () => {
    await mount()
    await screen.findByText('Weather key')
    await userEvent.click(screen.getByRole('button', { name: 'Where exactly?' }))
    const where = screen.getByTestId('saved-key-where').textContent ?? ''
    expect(where).toContain('WEATHER_API_KEY')
    expect(where).toContain('/Users/alex/.config/talos/app/keys/general/WEATHER_API_KEY')
  })

  it('Delete is beside the note that it does not cancel the key itself, and removes the row', async () => {
    const client = await mount()
    const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    expect(row.textContent).toContain(SECRET_WORDING.deleteNote)
    await userEvent.click(within(row).getByRole('button', { name: 'Delete Weather key' }))
    await waitFor(() => expect(screen.getByText(SAVED_KEYS_EMPTY)).toBeTruthy())
    expect(client.secret.calls).toContain('delete WEATHER_API_KEY')
  })

  it('Replace opens the same hidden field; Save writes the new value and the list stays', async () => {
    const client = await mount()
    const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
    const field = (await screen.findByTestId('secret-field')) as HTMLInputElement
    expect(field.type).toBe('password')
    expect(field.closest('[data-no-capture]')).toBeTruthy()
    fireEvent.change(field, { target: { value: 'fake-second-value' } })
    fireEvent.click(armed(screen.getByTestId('secret-save')))
    await waitFor(() => expect(client.secret.opened()).toBe('fake-second-value'))
    await waitFor(() => expect(screen.queryByTestId('secret-field')).toBeNull())
    expect(screen.getByText('Weather key')).toBeTruthy()
    expect(document.body.textContent).not.toContain('fake-second-value')
  })

  it('the Replace field says emptied when the page hides with a value in it, and nothing when it was empty', async () => {
    await mount()
    const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
    const field = (await screen.findByTestId('secret-field')) as HTMLInputElement
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(screen.queryByTestId('secret-error')).toBeNull()
    fireEvent.change(field, { target: { value: 'fake-typed' } })
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(screen.getByTestId('secret-error').textContent).toBe(SECRET_WORDING.emptied)
    expect(field.value).toBe('')
  })

  it('Cancel on a replacement empties and closes the field', async () => {
    await mount()
    const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
    fireEvent.change(await screen.findByTestId('secret-field'), { target: { value: 'x' } })
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('secret-field')).toBeNull()
  })

  it('hidden where the relay does not carry the frames', async () => {
    await mount({ relay: false })
    await act(async () => {})
    expect(screen.queryByTestId('saved-keys')).toBeNull()
  })

  it('a replacement field the Mac no longer has says so, says the old value is unchanged, and offers Replace again', async () => {
    const client = await mount()
    const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
    client.secret.restart() // the Mac forgets the one-time field
    fireEvent.change(screen.getByTestId('secret-field'), { target: { value: 'fake-second-value' } })
    fireEvent.click(armed(screen.getByTestId('secret-save')))
    const note = await screen.findByTestId('saved-keys-note')
    expect(note.textContent).toBe(
      'This field is no longer open, so nothing was saved. The old value is unchanged. Open Replace again.',
    )
    expect(screen.queryByTestId('secret-field')).toBeNull()
    expect(screen.getByRole('button', { name: 'Replace Weather key' })).toBeTruthy()
  })

  it('when the old file is gone by then, it does not claim an old value', async () => {
    const client = await mount()
    const rowEl = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    await userEvent.click(within(rowEl).getByRole('button', { name: 'Replace Weather key' }))
    const [only] = await client.secret.list()
    if (!only) throw new Error('no row')
    await client.secret.remove(only) // deleted from another device meanwhile
    client.secret.restart()
    fireEvent.change(screen.getByTestId('secret-field'), { target: { value: 'fake-second-value' } })
    fireEvent.click(armed(screen.getByTestId('secret-save')))
    const note = await screen.findByTestId('saved-keys-note')
    expect(note.textContent).toBe('This field is no longer open, so nothing was saved. Open Replace again.')
  })

  it('a refusal that leaves the field open (unreadable entry) keeps the field and does not close it', async () => {
    const client = await mount()
    const row = (await screen.findByText('Weather key')).closest('li') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: 'Replace Weather key' }))
    client.secret.next('unreadable')
    fireEvent.change(screen.getByTestId('secret-field'), { target: { value: 'fake-second-value' } })
    fireEvent.click(armed(screen.getByTestId('secret-save')))
    expect((await screen.findByTestId('secret-error')).textContent).toBe("Your entry couldn't be read. Try again.")
    expect(screen.getByTestId('secret-field')).toBeTruthy()
  })
})
