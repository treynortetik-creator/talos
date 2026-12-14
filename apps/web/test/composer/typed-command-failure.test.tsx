// A typed session command that is refused on the phone gives the command back, and keeps what was typed meanwhile.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { outcomeFromResult } from '../../src/features/session/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

const held: { finish: (o: { kind: 'error'; text: string; local: true }) => void } = { finish: () => {} }
// the bridge's own refusal, as the controller turns its `session.control.result` into an outcome (#1469)
const bridgeRefusal = () =>
  outcomeFromResult({ ok: false, code: 'worker_unavailable', text: "The session isn't running; start it first." })

vi.mock('../../src/features/session/store.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/session/store.ts')>()
  return {
    ...real,
    useSessionController: () => ({
      ...real.useSessionController(),
      typed: (_t: string, body: string) =>
        body === '/mcp disable echo'
          ? async () => bridgeRefusal()
          : body === '/compact'
            ? () =>
                new Promise((res) => {
                  held.finish = res
                })
            : null,
    }),
  }
})

afterEach(cleanup)

describe('a typed command refused on the phone', () => {
  it('keeps both the command and what was typed while it ran', async () => {
    const client = createFakeClient()
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await userEvent.type(box, '/compact')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(box.value).toBe('')
    await userEvent.type(box, 'newer words')
    held.finish({ kind: 'error', text: 'Not now.', local: true })
    await waitFor(() => expect(box.value).toBe('/compact\n\nnewer words'))
  })

  it('keeps the command in the box when the bridge itself refuses it', async () => {
    const client = createFakeClient()
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <Composer threadId="general" />
        </ClientProvider>
      </StorageProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    await userEvent.type(box, '/mcp disable echo')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(box.value).toBe('/mcp disable echo'))
  })

  it('a refusal in the bridge result is an outcome that gives the text back; a success does not', () => {
    expect(bridgeRefusal()).toMatchObject({ kind: 'error', giveBack: true })
    expect(bridgeRefusal()).not.toHaveProperty('local')
    expect(outcomeFromResult({ ok: true, text: 'echo is off now.' })).not.toHaveProperty('giveBack')
  })
})
