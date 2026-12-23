// WP-I5: `/open/<ref>`, where a named thread's iPhone notification lands. The real App and its real routes.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

async function open(url: string, answer: () => Response | Promise<Response>) {
  window.history.pushState({}, '', url)
  const fetchSpy = vi.fn(async () => answer())
  vi.stubGlobal('fetch', fetchSpy)
  const { App } = await import('../../src/App.tsx')
  const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  render(<App client={createFakeClient()} storage={createMemoryStorage()} />)
  return fetchSpy
}

const asksOf = (f: { mock: { calls: unknown[][] } }) =>
  f.mock.calls.filter(([url]) => String(url).startsWith('/api/push/ref/'))

describe('/open/<ref>', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('VITE_FAKE', '1')
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = () => {}
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('asks the relay what the reference means and goes to that thread', async () => {
    const f = await open('/open/r_AAAAAAAAAAAAAAAA', () => Response.json({ thread_id: 'inbox' }))
    await waitFor(() => expect(window.location.pathname).toBe('/t/inbox'))
    expect(String((f.mock.calls as unknown[][])[0]?.[0])).toBe('/api/push/ref/r_AAAAAAAAAAAAAAAA')
  })

  it.each([
    ['unknown reference (404)', () => Response.json({ error: 'not_found' }, { status: 404 })],
    ['a thread id that is not one', () => Response.json({ thread_id: '../../evil' })],
    ['no thread id', () => Response.json({})],
  ])('%s: lands on the start page, never anywhere else', async (_n, answer) => {
    await open('/open/r_AAAAAAAAAAAAAAAA', answer)
    await waitFor(() => expect(window.location.pathname).not.toMatch(/^\/open/))
    expect(window.location.pathname).not.toMatch(/evil|undefined/)
  })

  describe('when the relay could not be asked', () => {
    let visibility: DocumentVisibilityState = 'visible'
    beforeEach(() => {
      visibility = 'visible'
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    })
    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    const FAILURES: [string, () => Response | Promise<Response>][] = [
      ['no signal', () => Promise.reject(new TypeError('Load failed'))],
      ['the relay restarting (502)', () => new Response('bad gateway', { status: 502 })],
      ['too many requests (429)', () => new Response('', { status: 429 })],
      ['a sign-in page from the network (200, not JSON)', () => new Response('<html></html>')],
    ]
    /** The first ask fails with `first`; every later one gets `later`. */
    function failFirst(first: () => Response | Promise<Response>, later = () => Response.json({ thread_id: 'inbox' })) {
      let asked = 0
      return () => (asked++ === 0 ? first() : later())
    }
    const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
    /** Opens the app on a fake clock, once the app's own modules are loaded, and lets the first ask finish. */
    async function openFrozen(answer: () => Response | Promise<Response>) {
      await import('../../src/App.tsx')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const f = await open('/open/r_AAAAAAAAAAAAAAAA', answer)
      await settle()
      expect(asksOf(f)).toHaveLength(1)
      return f
    }

    it.each(FAILURES)('%s: stays, asks again after a short delay and opens the thread', async (_n, first) => {
      await openFrozen(failFirst(first))
      expect(window.location.pathname).toBe('/open/r_AAAAAAAAAAAAAAAA')
      await settle(2000)
      expect(window.location.pathname).toBe('/t/inbox')
    })

    it('a request that never answers is replaced when the signal is back, and given up on by itself', async () => {
      const f = await openFrozen(failFirst(() => new Promise<Response>(() => {})))
      await settle(5000)
      expect(screen.getByRole('button', { name: 'Show all threads' })).toBeTruthy()
      expect(asksOf(f)).toHaveLength(1)
      window.dispatchEvent(new Event('online'))
      await settle()
      expect(window.location.pathname).toBe('/t/inbox')
      cleanup()
      vi.useRealTimers()
      await openFrozen(failFirst(() => new Promise<Response>(() => {})))
      await settle(20_000)
      expect(window.location.pathname).toBe('/t/inbox')
    })

    describe('while the thread list’s code never loads (#2421)', () => {
      const KEEPS_TRYING = /keeps trying/i
      const TAP = '/open/r_AAAAAAAAAAAAAAAA'
      beforeEach(() => {
        vi.doMock('../../src/features/threads/ThreadList.tsx', () => new Promise<never>(() => {}))
      })
      afterEach(() => void vi.doUnmock('../../src/features/threads/ThreadList.tsx'))

      /** The way out is taken: the address has moved on, the page has not. */
      async function takenButStuck(answer: () => Response | Promise<Response>) {
        const f = await openFrozen(answer)
        expect(screen.getByText(KEEPS_TRYING)).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Show all threads' }))
        await settle()
        expect(window.location.pathname).toBe('/threads')
        expect(screen.getByText('Opening…')).toBeTruthy()
        return f
      }
      /** How a tapped notification is opened in a running app (main.tsx, features/native/attach.ts): the history entry has no key. */
      async function tapAgain() {
        act(() => {
          window.history.pushState(null, '', TAP)
          window.dispatchEvent(new PopStateEvent('popstate'))
        })
        await settle()
      }

      it('a new tap on the same notification asks again and opens the thread', async () => {
        const f = await takenButStuck(failFirst(() => Promise.reject(new TypeError('Load failed'))))
        await tapAgain()
        expect(asksOf(f)).toHaveLength(2)
        expect(window.location.pathname).toBe('/t/inbox')
      })
    })
  })
})
