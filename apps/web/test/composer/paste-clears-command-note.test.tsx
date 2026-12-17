// A slash-command error is about the command in the box: pasting over it clears the line (#925).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

vi.mock('../../src/features/session/store.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/session/store.ts')>()
  return {
    ...real,
    useSessionController: () => ({
      ...real.useSessionController(),
      typed: (_t: string, body: string) =>
        body === '/help'
          ? async () => ({ kind: 'error', text: 'Your Mac needs the update to run this here', local: true })
          : null,
    }),
  }
})

afterEach(cleanup)

describe('pasting over a command that was refused', () => {
  it('clears the command error', async () => {
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true, writable: true })
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await userEvent.type(box, '/help')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect((await screen.findByTestId('composer-note')).textContent).toContain('Your Mac needs the update')
    box.focus()
    box.select()
    fireEvent.paste(box, {
      clipboardData: { files: [], getData: (t: string) => (t === 'text/plain' ? 'Please check the notes' : '') },
    })
    expect(box.value).toContain('Please check the notes')
    expect(screen.queryByTestId('composer-note')).toBeNull()
  })
})
