// A published page's card whose fetch failed (the phone woke before its network) is asked for again when the relay connection
// is ready again (`readySeq` moves), without leaving the thread. An answer, a deleted page's 404 among them, is final.
import type { PageRefT } from '@talos-app/protocol'
import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PageCard } from '../../src/features/pages/PageCard.tsx'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const H = 'c'.repeat(64)
const ID = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
const REF: PageRefT = { page_id: ID, title: 'Trip budget', version: H }
const INFO = {
  id: ID,
  title: 'Trip budget',
  thread_id: 'trip',
  created_at: '2026-11-10T09:00:00.000Z',
  updated_at: '2026-11-11T09:00:00.000Z',
  current: H,
  versions: [{ hash: H, bytes: 4096, at: '2026-11-11T09:00:00.000Z' }],
  share: null,
}
const down = () => Promise.reject(new TypeError('Failed to fetch'))

/** Every ask the card made, as `GET /api/...`; `answer` decides each one. */
let asked: string[]
let answer: (ask: string) => Promise<Response>
function start(threadId = 'trip'): FakeClient {
  asked = []
  vi.stubGlobal('fetch', (u: string, init?: RequestInit) => {
    const ask = `${init?.method ?? 'GET'} ${u}`
    asked.push(ask)
    return answer(ask)
  })
  const client = setup()
  client.store.setState({ connection: 'offline' })
  renderWith(<PageCard pageRef={REF} threadId={threadId} />, client)
  return client
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)))
/** What every reconnect does to the store. */
const reconnect = async (client: FakeClient) => {
  act(() => client.store.setState((s) => ({ connection: 'online', readySeq: (s.readySeq ?? 0) + 1 })))
  await settle()
}
const pageAsks = () => asked.filter((a) => a === `GET /api/pages/${ID}`).length

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('the page card shows once the connection is back, without leaving the thread', async () => {
  answer = down
  const client = start()
  await settle()
  expect(pageAsks()).toBe(1)
  expect(screen.queryByTestId('page-card')).toBeNull()

  answer = async () => Response.json(INFO)
  await reconnect(client)
  expect(screen.queryByTestId('page-card')).not.toBeNull()
  expect(pageAsks()).toBe(2)
})
