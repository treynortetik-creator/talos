// A published page's card whose fetch failed (the phone woke before its network) is asked for again when the relay connection
// is ready again (`readySeq` moves), without leaving the thread. An answer, a deleted page's 404 among them, is final.
import type { PageRefT } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HTML_FRAME_TEXT } from '../../src/features/pages/HtmlFrameCard.tsx'
import { PageCard } from '../../src/features/pages/PageCard.tsx'
import { PAGES_TEXT } from '../../src/features/pages/pagesData.ts'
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
const downloadAsks = () => asked.filter((a) => a === `HEAD /p/${ID}/download`).length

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

it('asks once per reconnect while it keeps failing, never in between', async () => {
  answer = async () => new Response('{}', { status: 500 })
  const client = start()
  await settle()
  await settle()
  expect(pageAsks()).toBe(1)
  await reconnect(client)
  await settle()
  expect(pageAsks()).toBe(2)
  await reconnect(client)
  expect(pageAsks()).toBe(3)
  expect(screen.queryByTestId('page-card')).toBeNull()
})

it('an ask from before the reconnect that fails only after it is made again', async () => {
  let fail = () => {}
  answer = () =>
    new Promise((_, no) => {
      fail = () => no(new TypeError('Failed to fetch'))
    })
  const client = start()
  await reconnect(client)
  expect(pageAsks()).toBe(1) // still waiting for the first: no second one beside it
  answer = async () => Response.json(INFO)
  fail()
  await settle()
  expect(screen.queryByTestId('page-card')).not.toBeNull()
  expect(pageAsks()).toBe(2)
})

it('a deleted page draws no card and is not asked for again on a reconnect', async () => {
  answer = down
  const client = start()
  await settle()
  answer = async () => new Response('{}', { status: 404 })
  await reconnect(client)
  expect(screen.getByTestId('page-missing').textContent).toBe(PAGES_TEXT.missing)
  await reconnect(client)
  await reconnect(client)
  expect(pageAsks()).toBe(2)
  expect(screen.queryByTestId('page-card')).toBeNull()
  expect(document.querySelector('iframe')).toBeNull()
})

it("another thread's page still draws nothing after a reconnect, and is not asked for again", async () => {
  answer = down
  const client = start('work')
  await settle()
  answer = async () => Response.json(INFO)
  await reconnect(client)
  await reconnect(client)
  expect(pageAsks()).toBe(2)
  expect(screen.queryByTestId('page-card')).toBeNull()
  expect(screen.queryByTestId('page-missing')).toBeNull()
})

it('a card that loaded keeps its frame on a reconnect; only a failed Download check is asked again', async () => {
  answer = (ask) => (ask.startsWith('HEAD') ? down() : Promise.resolve(Response.json(INFO)))
  const client = start()
  await waitFor(() => expect(downloadAsks()).toBe(1))
  await settle()
  const frame = document.querySelector('iframe')
  const download = () => screen.queryByRole('link', { name: HTML_FRAME_TEXT.downloadLabel('Trip budget') })
  expect(frame).not.toBeNull()
  expect(download()).toBeNull()

  answer = async () => new Response(null, { status: 200 })
  await reconnect(client)
  expect(download()).not.toBeNull()
  await reconnect(client)
  expect(downloadAsks()).toBe(2)
  expect(pageAsks()).toBe(1)
  expect(document.querySelector('iframe')).toBe(frame)
})
