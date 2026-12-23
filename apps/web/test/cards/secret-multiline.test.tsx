// A key that is several lines (a PEM-like block) goes through the hidden field exactly as pasted (SecretField.tsx, #2464 review): the
// line breaks inside stay, only the one final line end is dropped, and a value that is too long is refused in words, never cut.
// Every value is made up.
import { SECRET_VALUE_MAX_BYTES } from '@talos-app/protocol'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const BLOCK = [
  '-----BEGIN FAKE TEST KEY-----',
  'ZmFrZS10ZXN0LWtleS1ub3QtcmVhbA==',
  'bW9yZS1mYWtlLWRhdGEtMDAwMA==',
  '-----END FAKE TEST KEY-----',
]

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

async function ask(client: FakeClient = setup()) {
  const card = await client.secret.raise()
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const field = () => screen.getByTestId('secret-field') as HTMLInputElement | HTMLTextAreaElement
const save = () => screen.getByTestId('secret-save') as HTMLButtonElement
const paste = (text: string) =>
  fireEvent.paste(field(), {
    clipboardData: { getData: (k: string) => (k === 'text' || k === 'text/plain' ? text : '') },
  })

describe('a value of several lines', () => {
  it('goes to the Mac exactly as pasted: the line breaks inside stay, only the one final line end is dropped', async () => {
    const client = await ask()
    paste(`${BLOCK.join('\n')}\n`)
    expect(field().type).toBe('password') // still hidden
    expect(screen.getByTestId('secret-multi-note').textContent).toContain('4 lines pasted')
    fireEvent.click(armed(save()))
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved: Weather key'))
    expect(client.secret.opened()).toBe(BLOCK.join('\n'))
  })

  it('keeps carriage returns as pasted (a block with Windows line ends is not rewritten)', async () => {
    const client = await ask()
    paste(`${BLOCK.join('\r\n')}\r\n`)
    fireEvent.click(armed(save()))
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved'))
    expect(client.secret.opened()).toBe(BLOCK.join('\r\n'))
  })

  it('Show reads it back with its lines, Hide hides it, and Clear empties it so a short one can be typed', async () => {
    await ask()
    paste(BLOCK.join('\n'))
    await userEvent.click(screen.getByTestId('secret-show'))
    expect((field() as HTMLTextAreaElement).value).toBe(BLOCK.join('\n'))
    await userEvent.click(screen.getByTestId('secret-show'))
    expect(field().type).toBe('password')
    await userEvent.click(screen.getByTestId('secret-clear'))
    expect(field().value).toBe('')
    expect(screen.queryByTestId('secret-multi-note')).toBeNull()
    fireEvent.change(field(), { target: { value: 'fake-short-value' } })
    expect(field().value).toBe('fake-short-value')
  })

  it('a one-line paste is left to the field as before (no note, still typed text)', async () => {
    await ask()
    paste('fake-one-line-value\n')
    expect(screen.queryByTestId('secret-multi-note')).toBeNull()
  })
})

describe('while hidden, the value is not in the page text', () => {
  it('a typed value and a pasted block are in no attribute or text of the page (the DOM property holds the typed one)', async () => {
    await ask()
    fireEvent.change(field(), { target: { value: 'fake-typed-value-7d41' } })
    expect(field().value).toBe('fake-typed-value-7d41')
    expect(field().hasAttribute('value')).toBe(false)
    expect(document.body.innerHTML).not.toContain('fake-typed-value-7d41')
    fireEvent.change(field(), { target: { value: '' } })
    paste(`${BLOCK.join('\n')}\n`)
    expect(document.body.innerHTML).not.toContain('BEGIN FAKE TEST KEY')
    expect(document.body.innerHTML).not.toContain('ZmFrZS10ZXN0')
  })
})

describe('a value that is too long', () => {
  it('is refused in plain words and sent nowhere: nothing is cut to fit', async () => {
    const client = await ask()
    fireEvent.change(field(), { target: { value: 'k'.repeat(SECRET_VALUE_MAX_BYTES + 1) } })
    expect(field().value).toHaveLength(SECRET_VALUE_MAX_BYTES + 1) // not cut by the field
    fireEvent.click(armed(save()))
    expect((await screen.findByTestId('secret-error')).textContent).toBe(
      'That is longer than 8 KB, the most Talos keeps. Nothing was saved.',
    )
    expect(client.secret.calls.filter((c) => c.startsWith('give'))).toEqual([])
  })

  it('counts bytes, not letters: 4000 two-byte letters are too long, and a value of exactly the most still goes', async () => {
    const client = await ask()
    fireEvent.change(field(), { target: { value: 'é'.repeat(4097) } })
    fireEvent.click(armed(save()))
    expect((await screen.findByTestId('secret-error')).textContent).toContain('longer than 8 KB')
    fireEvent.change(field(), { target: { value: 'k'.repeat(SECRET_VALUE_MAX_BYTES) } })
    fireEvent.click(armed(save()))
    await waitFor(() => expect(screen.getByTestId('secret-ended').textContent).toContain('Saved'))
    expect(client.secret.opened()).toHaveLength(SECRET_VALUE_MAX_BYTES)
  })
})
