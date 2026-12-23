// @vitest-environment jsdom
// Try again on an app view whose page has left the relay (after about a week): the card asks the Mac for the page, waits,
// and loads the frame when the page is back. A page the relay still holds is loaded without waiting for the Mac.
import { mkFrame, t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppViewCard } from '../../src/features/apps/AppViewCard.tsx'
import { resetSlots } from '../../src/features/apps/liveSlots.ts'
import { fetchTimeoutFor } from '../../src/features/threads/media.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { makeView } from './helpers.ts'

vi.setConfig({ testTimeout: t(90_000) })

/** What the relay answers a check of the page: a status, or 'down' for no answer at all. */
let relay: number | 'down' = 410
const probe = vi.fn(async (_url: string, _init?: RequestInit) => {
  if (relay === 'down') throw new TypeError('network')
  return new Response(null, { status: relay })
})

beforeEach(() => {
  resetSlots()
  relay = 410
  probe.mockClear()
  vi.stubGlobal('fetch', probe)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const frame = () => document.querySelector('iframe') as HTMLIFrameElement
const src = () => frame().getAttribute('src')
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const tap = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await wait(0)
}

/** A card whose app did not start, on a client that can ask the Mac for a file. */
async function failedCard() {
  const view = makeView()
  const asked: string[] = []
  const heard = new Map<string, Set<(f: never) => void>>()
  const base = createFakeClient()
  const client = Object.assign(Object.create(base) as typeof base, {
    fetchMedia: (id: string) => void asked.push(id),
    onFrame: (type: string, fn: (f: never) => void) => {
      const set = heard.get(type) ?? new Set()
      heard.set(type, set.add(fn))
      return () => void set.delete(fn)
    },
  })
  const hear = (type: string, f: unknown) =>
    act(() => {
      for (const fn of [...(heard.get(type) ?? [])]) fn(f as never)
    })
  const r = render(
    <ClientProvider client={client}>
      <AppViewCard view={view} />
    </ClientProvider>,
  )
  // the relay answers 410: the frame loads its error body, and no app ever says ui/initialize
  act(() => void fireEvent.load(frame()))
  await wait(10_000)
  return {
    ...r,
    view,
    asked,
    connection: (s: Parameters<typeof base.setConnection>[0]) => act(() => base.setConnection(s)),
    pinned: (devicePinned: boolean) => act(() => base.store.setState({ devicePinned })),
    ready: (id = view.page.media_id) => hear('media.ready', mkFrame('media.ready', { media_id: id })),
    refuse: (code: string, id = view.page.media_id) =>
      hear('error', { ...mkFrame('error', { code: code as 'internal', message: 'no' }), media_id: id }),
  }
}

describe('Try again on an app view whose page left the relay', () => {
  it('loads the app once the Mac has sent its page back, not in the tap', async () => {
    const c = await failedCard()
    await tap()
    expect(c.asked).toEqual([c.view.page.media_id])
    expect(src(), 'the page is not asked of a relay that still has none').toBe('about:blank')
    act(() => void fireEvent.load(frame()))
    expect(screen.getByTestId('app-view').dataset.state, 'the wait survives the blank frame loading').toBe('loading')
    expect(screen.getByTestId('app-loading').textContent).toMatch(/from your Mac/)
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    await wait(2_000)
    c.ready('md_01JZZZZZZZZZZZZZZZZZZZZZZZ')
    expect(src(), "another file's arrival is not this page's").toBe('about:blank')
    c.ready()
    expect(src()).toMatch(/\?r=1$/)
    expect(screen.queryByTestId('app-failed')).toBeNull()
    c.ready()
    await wait(60_000)
    expect(src(), 'loaded once, and no late failure over it').toMatch(/\?r=1$/)
    expect(screen.queryByTestId('app-failed')).toBeNull()
  })

  it('says so when the Mac does not answer, can be tapped again, and still loads a page that comes late', async () => {
    const c = await failedCard()
    await tap()
    await wait(fetchTimeoutFor(c.view.page.size))
    expect(screen.getByRole('alert').textContent).toMatch(/Your Mac didn't answer/)
    await tap()
    expect(c.asked).toHaveLength(2)
    expect(screen.queryByRole('alert')).toBeNull()
    await wait(fetchTimeoutFor(c.view.page.size))
    expect(src()).toBe('about:blank')
    c.ready()
    expect(src()).toMatch(/\?r=1$/)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('Try again on an app view whose page the relay still holds', () => {
  it('loads it without waiting for the Mac, and only once', async () => {
    relay = 200
    const c = await failedCard()
    await tap()
    expect(probe.mock.calls.map(([u, i]) => [u, i?.method])).toEqual([[`/media/${c.view.page.media_id}/app`, 'HEAD']])
    expect(src()).toMatch(/\?r=1$/)
    c.ready()
    c.refuse('internal')
    expect(src()).toMatch(/\?r=1$/)
    expect(screen.queryByTestId('app-failed')).toBeNull()
  })
})
