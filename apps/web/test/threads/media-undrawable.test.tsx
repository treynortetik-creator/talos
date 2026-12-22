// #1926: an image the relay still serves but the browser cannot draw (HEIC) must not make the Mac upload it again. The REAL
// socket client and card against FakeRelay. Every other answer of the relay is in media-load-error.test.tsx.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, t, waitFor } from '@talos-app/testkit'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

const { WebSocket: NodeWebSocket } = createRequire(
  resolve(import.meta.dirname, '../../../../packages/testkit/package.json'),
)('ws') as { WebSocket: typeof WebSocket }

let relay: FakeRelay | undefined
let client: SocketClient | undefined
let bridge: FakeBridge | undefined
const realFetch = globalThis.fetch

beforeEach(() => {
  // the relay HAS the file
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) =>
    String(url).includes('/media/')
      ? new Response(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]), {
          status: 200,
          headers: { 'content-type': 'image/heic' },
        })
      : realFetch(url as string, init),
  )
})
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  client?.close()
  await bridge?.close()
  bridge = undefined
  await relay?.stop()
})

async function start() {
  relay = await new FakeRelay().start()
  bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
  const c = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    WebSocketImpl: NodeWebSocket,
  })
  client = c
  await c.ensureDevice()
  await c.start({ pinned: true })
  await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
  return c
}

const fetchFrames = () =>
  (relay as FakeRelay).frames
    .filter((f) => f.direction === 'from_app' && f.raw.type === 'media.fetch')
    .map((f) => f.raw)

const att = (kind: AttachmentRefT['kind'], mime: string, name: string): AttachmentRefT => ({
  media_id: newId('md'),
  kind,
  role: 'attachment',
  mime,
  name,
  size: 2048,
  sha256: 'a'.repeat(64),
})

describe('an image the relay holds but the browser cannot draw', () => {
  it('does not ask the Mac to send a HEIC photo again while the relay still serves it', async () => {
    const c = await start()
    const a = att('image', 'image/heic', 'IMG_2041.heic')
    render(
      <ClientProvider client={c}>
        <AttachmentView att={a} message={{ id: newId('m'), thread_id: 'general' } as never} onOpenImage={() => {}} />
      </ClientProvider>,
    )
    expect((await fetch(`/media/${a.media_id}`)).status).toBe(200) // control: the relay serves it
    const first = (await screen.findByAltText('IMG_2041.heic')).getAttribute('src')
    fireEvent.error(screen.getByAltText('IMG_2041.heic')) // Chrome and Firefox cannot decode HEIC
    await waitFor(() => screen.queryByAltText('IMG_2041.heic')?.getAttribute('src') !== first, 4000, 'a second load')
    fireEvent.error(screen.getByAltText('IMG_2041.heic'))
    expect((await screen.findByTestId('media-unopened')).textContent).not.toMatch(/Mac|gone/)
    await new Promise((r) => setTimeout(r, t(500)))
    expect(fetchFrames()).toHaveLength(0)
    expect(screen.queryByTestId('media-fetching')).toBeNull()
  })
})
