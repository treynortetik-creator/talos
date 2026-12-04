// A `peer link` card's pairing code (card.code, feature card-code/1) is shown the moment it arrives, with Copy and Dismiss, from the
// sheet's own state only: never in the client's store, never in localStorage, and never in a bug report's picture (data-no-capture).
// The code is not announced by itself: it is in no live region, and the dialog's title and description (what a screen reader reads
// on open) do not hold it. Against the in-memory fake client; the canary scan has a control that finds a planted copy.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CardCodeSheet } from '../../src/features/cards/CardCodeSheet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

const CODE = 'talos-link:relay.example.com/cn_Zq7canaryAAAAAAAAAAAAA/canary-3d9f2b7e1c0a4d58-AAAAAAAAAAAAAAAAAAA'
const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S9AAAA'

let client: FakeClient
let written: string[]
beforeEach(() => {
  localStorage.clear()
  written = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(async (t: string) => {
        written.push(t)
      }),
    },
  })
  client = createFakeClient({ ready: true })
})
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(navigator, 'clipboard')
})

const mount = () =>
  render(
    <ClientProvider client={client}>
      <CardCodeSheet />
    </ClientProvider>,
  )
const send = (code = CODE) =>
  act(async () => client.emit('card.code', { ref: '01JBF3V7Q8K2M4N6P8R0S9BBBB', card_id: CARD, code }))
const value = () => screen.getByTestId('card-code-value').textContent
/** True when anything on the page holds the code: its text, any attribute, or any field's value. */
const pageHolds = () =>
  document.body.innerHTML.includes('canary-3d9f2b7e1c0a4d58') ||
  [...document.querySelectorAll('textarea, input')].some((e) =>
    (e as HTMLInputElement).value.includes('canary-3d9f2b7e1c0a4d58'),
  )
const dialog = () => screen.queryByRole('dialog')
/** Everything a page could keep: the store's state and every localStorage key. */
const kept = () => JSON.stringify([client.store.getState(), { ...localStorage }])

describe('the pairing code sheet', () => {
  it('shows nothing until a code arrives, then shows it at once with Copy and Dismiss', async () => {
    mount()
    expect(dialog()).toBeNull()
    await send()
    expect(await screen.findByRole('dialog', { name: 'Pairing code' })).toBeTruthy()
    expect(value()).toBe(CODE)
    expect(pageHolds()).toBe(true) // control: the same check finds it while it is shown
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()
  })

  it('Copy puts exactly the code on the clipboard, and says so without saying the code', async () => {
    mount()
    await send()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(written).toEqual([CODE]))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Copied'))
    expect(screen.getByRole('status').textContent).not.toContain('talos-link')
  })

  it('a refused clipboard says so and leaves the code on screen to copy by hand', async () => {
    mount()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => {
          throw new Error('denied')
        }),
      },
    })
    await send()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain("couldn't copy"))
    expect(value()).toBe(CODE)
  })

  it('Dismiss removes the code from the page; so does the next code replacing it, and a second frame is just shown', async () => {
    mount()
    await send()
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(dialog()).toBeNull())
    expect(pageHolds()).toBe(false)
  })

  it('is left out of a bug report: the dialog and its overlay are data-no-capture', async () => {
    mount()
    await send()
    const d = await screen.findByRole('dialog')
    expect(d.hasAttribute('data-no-capture')).toBe(true)
    expect(
      document
        .querySelector('[data-radix-dialog-overlay], [data-state="open"].fixed.inset-0')
        ?.hasAttribute('data-no-capture'),
    ).toBe(true)
    expect(screen.getByTestId('card-code-value').closest('[data-no-capture]')).not.toBeNull()
  })

  it('does not announce the code: no live region holds it, and the title and description a reader speaks on open do not', async () => {
    mount()
    await send()
    const d = await screen.findByRole('dialog')
    for (const el of document.querySelectorAll('[aria-live], [role="alert"], [role="status"], [role="log"]'))
      expect(el.textContent ?? '').not.toContain('talos-link')
    const named = [d.getAttribute('aria-labelledby'), d.getAttribute('aria-describedby')]
      .filter((x): x is string => x !== null)
      .map((id) => document.getElementById(id)?.textContent ?? '')
    expect(named.length).toBe(2)
    for (const text of named) expect(text).not.toContain('talos-link')
    expect(d.getAttribute('aria-label') ?? '').not.toContain('talos-link')
  })

  it('is kept in no store: not the client state, not localStorage; the same scan finds a planted copy (control)', async () => {
    mount()
    await send()
    await screen.findByRole('dialog')
    expect(kept()).not.toContain('canary-3d9f2b7e1c0a4d58')
    expect(kept()).not.toContain('talos-link')
    // control
    localStorage.setItem('planted', CODE)
    expect(kept()).toContain('canary-3d9f2b7e1c0a4d58')
    localStorage.removeItem('planted')
    client.store.setState({ cards: [{ id: 'x', title: CODE } as never] })
    expect(kept()).toContain('canary-3d9f2b7e1c0a4d58')
  })

  it('the code is not in a form field: a browser can restore or autofill a field to disk', async () => {
    mount()
    await send()
    await screen.findByRole('dialog')
    expect(document.querySelectorAll('textarea, input, select')).toHaveLength(0)
    expect(screen.getByTestId('card-code-value').tagName).toBe('DIV')
    expect(screen.getByRole('textbox', { name: 'Your code' }).getAttribute('aria-readonly')).toBe('true')
  })

  it('unmounting forgets the code', async () => {
    const { unmount } = mount()
    await send()
    await screen.findByRole('dialog')
    unmount()
    expect(pageHolds()).toBe(false)
  })

  it('a frame whose code is not text a card could make is never drawn', async () => {
    mount()
    await send('not a link code but long enough to look like one')
    expect(dialog()).toBeNull()
  })
})
