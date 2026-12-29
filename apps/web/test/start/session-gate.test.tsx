import { t } from '@talos-app/testkit'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from '../../src/App.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }))
  Element.prototype.scrollIntoView = () => {}
  window.history.pushState({}, '', '/')
  vi.stubGlobal('fetch', async () => Response.json({ signed_in: true, device_pinned: true }))
  useSession.setState(useSession.getInitialState(), true)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

async function mount(broken = false) {
  const rig = scriptedSockets()
  const storage = createMemoryStorage()
  const client = createSocketClient({
    storage,
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: rig.Impl,
    isOnline: () => !broken,
  })
  await client.ensureDevice()
  const id = '01JZ0000000000000000000001'
  await storage.put('outbox', id, {
    id,
    order: 1,
    kind: 'message',
    clientMsgId: `m_${id}`,
    threadId: 'general',
    bytes: '{}',
  })
  const all = storage.all.bind(storage)
  if (broken)
    storage.all = async () => {
      throw new DOMException('Database closing', 'InvalidStateError')
    }
  render(<App client={client} storage={storage} />)
  return {
    client,
    storage,
    rig,
    restore: () => {
      storage.all = all
    },
  }
}

it.each([
  ['expired', true, false],
  ['device_changed', true, true],
  ['signed_in_again', true, true],
  ['revoked', false, false],
  ['', false, false],
] as const)('4401 %s preserves only data belonging to the current session', async (reason, queue, local) => {
  const { client, storage, rig } = await mount()
  await waitFor(() => expect(client.store.getState().connection).toBe('online'), { timeout: t(10000) })
  await storage.put('cache', 'snapshot', { messages: { general: [{ text: 'cached' }] } })
  await storage.put('drafts', 'general', 'half a thought')
  await storage.put('schedules', 's1', { id: 's1' })
  rig.sockets.at(-1)!.onclose!({ code: 4401, reason })
  await waitFor(() => expect(window.location.pathname).toBe('/login'), { timeout: t(10000) })
  await waitFor(async () => {
    expect(await storage.all('outbox')).toHaveLength(queue ? 1 : 0)
    expect(await storage.get('drafts', 'general')).toBe(local ? 'half a thought' : undefined)
    expect(await storage.all('schedules')).toHaveLength(local ? 1 : 0)
    expect((await storage.get('cache', 'snapshot')) !== undefined).toBe(local)
  })
})

it('Retry recovers the saved queue after a storage failure at startup', async () => {
  const { client, restore } = await mount(true)
  const retry = await screen.findByRole('button', { name: /try again/i }, { timeout: t(10000) })
  expect(client.outboxSize()).toBe(0)
  restore()
  fireEvent.click(retry)
  await waitFor(() => expect(client.outboxSize()).toBe(1), { timeout: t(10000) })
})
