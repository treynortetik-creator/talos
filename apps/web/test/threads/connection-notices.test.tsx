import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { MetaProvider } from '../../src/lib/connectionMeta.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

// A network that lets HTTPS through but not the live connection (hotel, office): the banner names it and gives the way out.
// The real socket client and the real Banners; the sockets and the relay's HTTPS answers are driven by the test, on fake time.
describe('live connection blocked', () => {
  const BLOCKED = /This network (blocks|may be blocking) Talos's live connection/
  const UNREACHABLE = /Can't reach your server/
  const WITHIN_MS = 15_000

  const me = () => Response.json({ device_pinned: true, has_passkey: true })

  let https: (path: string) => Promise<Response>
  let onDial: (s: FakeWs) => void
  let visible: boolean
  let client: SocketClient
  let sockets: FakeWs[]

  /** How each kind of network in the issue treats a dial. */
  const refuse = (s: FakeWs) => void setTimeout(() => s.fail(1006), 50)
  const good = (s: FakeWs) => void setTimeout(() => s.up(), 50)
  class Ws extends FakeWs {
    constructor() {
      super()
      onDial(this)
    }
  }

  beforeEach(async () => {
    sockets = resetFakeSockets()
    resetLinkShownForTests()
    setLinkGraceForTests(null)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.spyOn(console, 'info').mockImplementation(() => {})
    visible = true
    https = async () => me()
    onDial = good
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: Ws as unknown as typeof WebSocket,
      backoff: { random: () => 0.5 },
      isOnline: () => true,
      isVisible: () => visible,
      fetchImpl: (async (path: string) => https(path)) as typeof fetch,
    })
    await client.ensureDevice()
  })
  afterEach(() => {
    cleanup()
    client.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
    setLinkGraceForTests(0)
  })

  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  async function open(ui = <Banners />) {
    await client.start({ pinned: true })
    render(
      <MemoryRouter>
        <MetaProvider store={client.meta}>
          <ClientProvider client={client}>{ui}</ClientProvider>
        </MetaProvider>
      </MemoryRouter>,
    )
  }
  /** Online on a good network, then the network turns into `kind`. */
  async function thenNetwork(kind: (s: FakeWs) => void) {
    await open()
    await pass(5_000)
    expect(client.store.getState().connection).toBe('online')
    onDial = kind
    act(() => sockets.at(-1)?.fail(1006))
  }

  describe('HTTPS works and the live connection keeps failing', () => {
    it('goes away once the link is back and stays up, with no other notice in between', async () => {
      await thenNetwork(refuse)
      await pass(WITHIN_MS)
      expect(screen.getByText(BLOCKED)).toBeTruthy()
      onDial = good
      act(() => client.reconnect())
      for (let i = 0; i < 50; i++) {
        await pass(100)
        expect(screen.queryByText(UNREACHABLE)).toBeNull()
      }
      expect(screen.queryByText(BLOCKED)).toBeNull()
    })
  })

  it('frequent visibility changes stay under the relay limit of 30 dials per minute', async () => {
    await thenNetwork(refuse)
    const before = sockets.length
    for (let i = 0; i < 60; i++) {
      visible = !visible
      document.dispatchEvent(new Event('visibilitychange'))
      await pass(1000)
    }
    const attempts = sockets.length - before
    expect(attempts).toBeGreaterThan(0)
    expect(attempts).toBeLessThan(30)
  })
})
