// @vitest-environment jsdom
// Moving around the running app: the view the owner is leaving stays up until the next one can be drawn. No launch screen,
// no "Loading…" page and no blank page in between.
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stops: (() => void)[] = []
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
  for (const s of stops.splice(0)) s()
  cleanup()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const main = () => document.querySelector('main')

async function app(path: string) {
  window.history.pushState({}, '', path)
  const { App } = await import('../../src/App.tsx')
  const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  render(<App client={createFakeClient()} storage={createMemoryStorage()} />)
  await waitFor(() => expect(document.querySelector('[data-testid="thread-screen"]')).not.toBeNull())
}

/** Every bad thing the owner was shown while moving. */
function watchFlashes(): string[] {
  const bad: string[] = []
  const look = () => {
    if (document.querySelector('[data-boot-screen]')) bad.push('launch screen')
    const text = main()?.textContent ?? ''
    const drawn = Array.from(main()?.children ?? []).some(
      (c) => (c as HTMLElement).style.display !== 'none' && (c.textContent ?? '') !== '',
    )
    if (!drawn) bad.push('blank')
    if (/^\s*(Loading…|Opening…)\s*$/.test(text)) bad.push(text.trim())
  }
  const watch = new MutationObserver(look)
  watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  stops.push(() => watch.disconnect())
  return bad
}

const go = (path: string) =>
  act(async () => {
    window.history.pushState(null, '', path)
    window.dispatchEvent(new PopStateEvent('popstate'))
  })

describe('switching views in the running app', () => {
  it.each([
    // held on main before #442 too: a guard, not a proof that the flash the owner saw between threads is gone
    ['another thread', '/t/inbox', '[data-testid="thread-screen"]'],
    ['the thread list', '/threads', '[aria-label="Thread list"]'],
    ["a thread's overview", '/t/general/overview', 'h1'],
    ['the welcome page', '/welcome', 'h1'],
    ['a message found by search', '/t/general?m=m_01JZ0000000000000000000001', 'main > *'],
    ['search', '/search', 'input'],
  ])('%s: the old view stays until the new one is drawn', async (_name, path, landed) => {
    await app('/t/general')
    const old = document.querySelector('[data-testid="thread-screen"]')
    const bad = watchFlashes()
    await go(path)
    await waitFor(() => {
      expect(old?.isConnected).toBe(false)
      expect(main()?.parentElement?.querySelector(landed)).not.toBeNull()
    })
    expect(bad).toEqual([])
  })
})

describe('a tapped notification for a named thread', () => {
  const ref = '/open/r_AAAAAAAAAAAAAAAA'
  async function tapper(answer: () => Promise<Response>) {
    vi.stubGlobal('fetch', vi.fn(answer))
    return import('../../src/features/launch/pushRef.ts')
  }
  const went = () => {
    const to: string[] = []
    return { to, go: (p: string) => void to.push(p) }
  }

  it('goes straight to the thread once the relay has said which one', async () => {
    let answer = (_: Response) => {}
    const { openTappedPath } = await tapper(() => new Promise((r) => (answer = r)))
    const { to, go: nav } = went()
    openTappedPath(ref, nav)
    expect(to).toEqual([]) // the current view stays
    answer(Response.json({ thread_id: 'inbox' }))
    await waitFor(() => expect(to).toEqual(['/t/inbox']))
  })
})
