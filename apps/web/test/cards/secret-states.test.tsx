// States of the private card that the first round missed (#2464 review): a field emptied for privacy while the Mac was away, a No thanks
// while the Mac was away, a No thanks that is still "resolved", a value of exactly the most plus a line end, and Settings with an older Mac.
import { SECRET_VALUE_MAX_BYTES, SECRET_WORDING } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

afterEach(() => cleanup())

async function ask(client: FakeClient = setup()) {
  const card = await client.secret.raise()
  renderWith(<LiveCard id={card.id} />, client)
  return { client, card }
}
const field = () => screen.getByTestId('secret-field') as HTMLInputElement
const save = () => screen.getByTestId('secret-save') as HTMLButtonElement

describe('H2: the words follow what is true about the field', () => {
  it('after the Mac was away at Save and the field was then emptied for privacy, it does not say the entry is still here', async () => {
    const { client } = await ask()
    fireEvent.change(field(), { target: { value: 'fake-kept-value' } })
    act(() => client.setMacOnline(false))
    fireEvent.click(armed(save()))
    expect((await screen.findByTestId('secret-error')).textContent).toBe(SECRET_WORDING.offline)
    act(() => {
      window.dispatchEvent(new Event('pagehide')) // the phone is locked
    })
    await waitFor(() => expect(field().value).toBe(''))
    expect(screen.getByTestId('secret-error').textContent).toBe('Emptied to keep it private. Paste it again.')
  })
})

describe('H3 and H4: No thanks', () => {
  it('while the Mac is away it shows Not given at once, and Save can no longer be sent', async () => {
    const { client } = await ask()
    act(() => client.setMacOnline(false))
    client.resolveCard = async () => {} // taken by the relay, the card itself has not changed yet
    await userEvent.click(screen.getByTestId('secret-second'))
    expect((await screen.findByTestId('secret-ended')).textContent).toContain('Not given')
    expect(screen.queryByTestId('secret-save')).toBeNull()
    expect(screen.queryByTestId('secret-field')).toBeNull()
    expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
  })

  it('a card that is resolved by a No thanks says Not given, not Saving…', async () => {
    const { client, card } = await ask()
    act(() =>
      client.store.setState((s) => ({
        cards: s.cards.map((x) =>
          x.id === card.id
            ? {
                ...x,
                state: 'resolved' as const,
                resolution: {
                  action: 'kill' as const,
                  at: '2026-10-28T15:00:00.000Z',
                  edited: false,
                  payload_hash: x.payload_hash,
                },
              }
            : x,
        ),
      })),
    )
    await waitFor(() => expect(document.body.textContent).toContain('Not given'))
    expect(document.body.textContent).not.toContain('Saving…')
  })
})

describe('H7: the bytes that are checked are the bytes that are sealed', () => {
  it('exactly the most plus a line end is refused in words, not reported as a lost connection', async () => {
    const { client } = await ask()
    const text = `a\n${'k'.repeat(SECRET_VALUE_MAX_BYTES - 2)}\n` // 2 + 8190 + 1 = 8193 bytes
    fireEvent.paste(field(), { clipboardData: { getData: () => text } })
    fireEvent.click(armed(save()))
    expect((await screen.findByTestId('secret-error')).textContent).toBe(SECRET_WORDING.tooLong)
    expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
  })
})

describe('H8: the words under the field match what is in it', () => {
  const hide = () => act(() => void window.dispatchEvent(new Event('pagehide')))
  const errText = () => screen.queryByTestId('secret-error')?.textContent ?? null
  const fail = async (client: FakeClient) => {
    act(() => client.setMacOnline(false))
    fireEvent.click(armed(save()))
    await screen.findByTestId('secret-error')
  }

  it('a Save on its way, the phone locked, the connection fails: the field is empty and the words say emptied, not still here', async () => {
    const client = setup()
    await ask(client)
    let reject: (e: Error) => void = () => {}
    client.secret.give = () =>
      new Promise((_, r) => {
        reject = r
      })
    fireEvent.change(field(), { target: { value: 'fake-in-flight' } })
    fireEvent.click(armed(save()))
    hide()
    await act(async () => reject(new Error('gone')))
    await waitFor(() => expect(errText()).toBe(SECRET_WORDING.emptied))
    expect(field().value).toBe('')
  })

  it('a failed Save, the phone locked, the value pasted again: the emptied words are gone beside the filled field', async () => {
    const client = setup()
    await ask(client)
    fireEvent.change(field(), { target: { value: 'fake-one' } })
    await fail(client)
    hide()
    await waitFor(() => expect(errText()).toBe(SECRET_WORDING.emptied))
    fireEvent.paste(field(), { clipboardData: { getData: () => 'fake-two' } })
    expect(errText()).toBeNull()
    fireEvent.change(field(), { target: { value: 'fake-three' } })
    expect(errText()).toBeNull()
  })

  it('a failed Save of several lines, then Clear: "still here" is gone', async () => {
    const client = setup()
    await ask(client)
    fireEvent.paste(field(), { clipboardData: { getData: () => 'a\nb\nc' } })
    await fail(client)
    expect(errText()).toBe(SECRET_WORDING.offline)
    fireEvent.click(screen.getByTestId('secret-clear'))
    expect(errText()).toBeNull()
  })

  it('a failed Save, then a No thanks that fails to send: "still here" is gone', async () => {
    const client = setup()
    await ask(client)
    fireEvent.change(field(), { target: { value: 'fake-x' } })
    await fail(client)
    client.resolveCard = async () => {
      throw new Error('That did not go through.')
    }
    fireEvent.click(screen.getByTestId('secret-second'))
    await waitFor(() => expect(document.body.textContent).not.toContain('Your entry is still here'))
  })

  it('a Save on an empty field, then the page hidden: no "Emptied", nothing was entered', async () => {
    await ask()
    fireEvent.click(armed(save()))
    await screen.findByTestId('secret-error')
    hide()
    expect(errText()).not.toBe(SECRET_WORDING.emptied)
  })

  it('a value typed and never saved, then the page hidden: the field empties and says so', async () => {
    await ask()
    fireEvent.change(field(), { target: { value: 'fake-typed' } })
    hide()
    await waitFor(() => expect(errText()).toBe(SECRET_WORDING.emptied))
    expect(field().value).toBe('')
  })

  it('after a successful Save no message stays', async () => {
    const client = setup()
    await ask(client)
    fireEvent.change(field(), { target: { value: 'fake-ok' } })
    await fail(client)
    act(() => client.setMacOnline(true))
    fireEvent.change(field(), { target: { value: 'fake-ok' } })
    fireEvent.click(armed(save()))
    await waitFor(() => expect(screen.queryByTestId('secret-field')).toBeNull())
    expect(screen.queryByTestId('secret-error')).toBeNull()
  })
})
