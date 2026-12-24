// The thread's state banners take one compact line: the first notice's cause, its Retry or Health action, and a More button
// that opens every notice in full. Nothing a banner said or did is lost, only folded. Driven through the real Banners.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stubStatus(body: unknown | null) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      body === null ? new Response('nope', { status: 500 }) : new Response(JSON.stringify(body), { status: 200 }),
    ),
  )
}

type State = Partial<ReturnType<ReturnType<typeof createFakeClient>['store']['getState']>>
function mount(state: State, meta = createMetaStore()) {
  const client = createFakeClient()
  client.store.setState(state as never)
  const reconnect = vi.spyOn(client, 'reconnect')
  render(
    <MemoryRouter>
      <MetaProvider store={meta}>
        <ClientProvider client={client}>
          <Banners />
        </ClientProvider>
      </MetaProvider>
    </MemoryRouter>,
  )
  return { client, reconnect }
}

describe('the compact banner line', () => {
  it('the offline notice keeps Retry on the line, one tap, and has nothing to fold', async () => {
    stubStatus(null)
    const { reconnect } = mount({ connection: 'offline' })
    expect(screen.getByText("You're offline. Messages send later.")).toBeTruthy()
    expect(screen.queryByRole('button', { name: /More/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(reconnect).toHaveBeenCalledTimes(1)
  })
})
