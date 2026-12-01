// A tap whose message cannot be queued, through the real client: it adds the owner's row and takes it out again, so the buttons
// come back, and they must come back with the line that says the tap did not go.
import type { MessageT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { resetFailedTaps, shownChoicesId } from '../../src/features/threads/ChoiceButtons.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider, useTalos } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

afterEach(() => {
  cleanup()
  resetFailedTaps()
})

const asked = {
  id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
  thread_id: 'general',
  seq: 1,
  author: 'agent',
  kind: 'text',
  text: 'Shall I go on?',
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: '2026-11-30T15:00:00.000Z',
  choices: ['Yes', 'No'],
} as MessageT

function Thread() {
  const messages = useTalos((s) => s.messages.general) ?? []
  const open = shownChoicesId(messages, true)
  return (
    <>
      {messages.map((m) => (
        <MessageView
          key={m.id}
          message={m}
          cards={[]}
          inbox={[]}
          onOpenImage={() => {}}
          onOpenItem={() => {}}
          choicesOpen={m.id === open}
        />
      ))}
    </>
  )
}

describe('a tap that cannot be queued', () => {
  it('brings the buttons back with the tap-it-again line, and a later good tap clears the line', async () => {
    const mem = createMemoryStorage()
    let refuse = true
    const storage: Storage = {
      ...mem,
      get: mem.get.bind(mem),
      all: mem.all.bind(mem),
      del: mem.del.bind(mem),
      clear: mem.clear.bind(mem),
      put: (store, key, value) =>
        refuse && store === 'outbox'
          ? Promise.reject(new DOMException('The quota has been exceeded.', 'QuotaExceededError'))
          : mem.put(store, key, value),
    }
    const client = createSocketClient({ storage, wsUrl: 'ws://127.0.0.1:1/ws', isOnline: () => false })
    await client.ensureDevice()
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [asked] } }))
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>
            <Thread />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
    expect(screen.queryByTestId('msg-choice-error')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
    // the owner's row went in and came out again: the question is the newest message and its buttons are back, with the line
    expect(await screen.findByTestId('msg-choice-error')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy()
    expect(client.store.getState().messages.general?.map((m) => m.author)).toEqual(['agent'])

    refuse = false
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(screen.queryByTestId('msg-choices')).toBeNull())
    const rows = client.store.getState().messages.general ?? []
    expect(rows.at(-1)).toMatchObject({ author: 'owner', text: 'Yes', reply_to: asked.id })
    client.close()
  })
})
