// @vitest-environment jsdom
// A thread opened after `ready` but before the page of the catch-up that holds its new replies, then left again.
import { newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { act, cleanup, render } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { Timeline } from '../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../src/lib/client.ts'
import { SNAPSHOT } from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { scriptedSockets } from './helpers/scripted-socket.ts'

let c: SocketClient | undefined
afterEach(() => {
  cleanup()
  c?.close()
})
const at = () => new Date().toISOString()
const msg = (seq: number) => ({
  id: newId('m'),
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `reply ${seq}`,
  format: 'markdown',
  attachments: [],
  via: 'app',
  created_at: at(),
})
const reply = (seq: number) => ({ ...mkFrame('reply', { message: msg(seq) }), relay: { seq, received_at: at() } })

async function world() {
  const rig = scriptedSockets({
    server_seq: 320,
    unread: { general: 3 },
    read_upto: { general: 15 },
    threads: [
      { id: 'general', name: 'General', kind: 'fixed', order: 0, archived: false, notify: 'all', created_at: at() },
    ],
  })
  const storage = createMemoryStorage()
  await storage.put('cache', SNAPSHOT, { messages: { general: [{ ...msg(15), seq: 15 }] }, lastSeq: 15 })
  c = createSocketClient({ storage, wsUrl: 'ws://scripted.invalid/ws', WebSocketImpl: rig.Impl, isOnline: () => true })
  await c.ensureDevice()
  await c.start({ pinned: true })
  await waitFor(() => c?.store.getState().connection === 'online', 4000, 'online')
  const cl = c
  // page 1: other threads' rows only; more to come
  rig.push(mkFrame('catchup.batch', { from_seq: 16, to_seq: 215, frames: [], more: true }))
  const page2 = () =>
    rig.push(mkFrame('catchup.batch', { from_seq: 216, to_seq: 320, frames: [318, 319, 320].map(reply), more: false }))
  const show = () =>
    render(
      <ClientProvider client={cl}>
        <MemoryRouter>
          <Timeline threadId="general" onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />
        </MemoryRouter>
      </ClientProvider>,
    )
  return { rig, cl, page2, show, storage }
}
const marks = (rig: ReturnType<typeof scriptedSockets>) => rig.sent('thread.read').map((f) => f.up_to_seq)

it('opened and left before the replies came: they were never on screen and still count', async () => {
  const { cl, page2, show, rig } = await world()
  const v = show()
  await act(async () => {})
  v.unmount()
  await act(async () => page2())
  expect({ unread: cl.store.getState().unread.general, marks: marks(rig) }).toEqual({ unread: 3, marks: [] })
})
it('opened and still open when they come: the relay is told they were read', async () => {
  const { page2, show, rig } = await world()
  show()
  await act(async () => {})
  await act(async () => page2())
  expect(marks(rig).at(-1)).toBe(320)
})
it('the link drops between two pages and the app is reloaded: a thread opened offline keeps its unread', async () => {
  const { cl, storage } = await world()
  await vi.waitFor(async () =>
    expect((await storage.get<{ catchingUp?: boolean }>('cache', SNAPSHOT))?.catchingUp).toBe(true),
  )
  cl.close()
  c = createSocketClient({
    storage,
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: scriptedSockets().Impl,
    isOnline: () => false,
  })
  await c.ensureDevice()
  await c.start({ pinned: true })
  const again = c
  render(
    <ClientProvider client={again}>
      <MemoryRouter>
        <Timeline threadId="general" onOpenItem={() => {}} scrollRef={createRef<HTMLDivElement>()} />
      </MemoryRouter>
    </ClientProvider>,
  )
  await act(async () => {})
  expect(again.store.getState().unread.general).toBe(3)
})
