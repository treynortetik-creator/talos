import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { Suspense, startTransition } from 'react'
import { createRoot } from 'react-dom/client'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/App.tsx'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { firstScreenDrawn, lazyScreen } from '../../src/ui/lazyPanel.tsx'
import { makeCard, setup } from '../cards/helpers.tsx'
import { stubPage } from '../helpers/stub-page.ts'

// read once, when App is loaded: without it the sign-in gate stands in front of every route
vi.hoisted(() => vi.stubEnv('VITE_FAKE', '1'))
afterAll(() => vi.unstubAllEnvs())
afterEach(() => [cleanup(), vi.unstubAllGlobals()])

function start(path: string, cards = [] as ReturnType<typeof makeCard>[]) {
  const client = setup({ cards })
  client.store.setState((s) => ({ ...s, connection: 'online', readySeq: 1 }))
  history.replaceState(null, '', path)
  stubPage()
  render(<App client={client} storage={createMemoryStorage()} />)
  return client
}

describe('a card that is gone', () => {
  it('lands on the main thread with the sentence', async () => {
    const client = start('/card/nothing-there')
    act(() => client.store.setState((s) => ({ ...s, readySeq: 2 })))
    await waitFor(() => expect(location.pathname).toBe('/t/general'), { timeout: t(8000) })
    await screen.findByTestId('card-gone')
  })

  it('a card that is there opens its thread', async () => {
    const card = makeCard({ thread_id: 'general' })
    start(`/card/${card.id}`, [card])
    await screen.findByTestId('thread-screen', {}, { timeout: 5000 })
    expect(location.pathname).toBe(`/card/${card.id}`)
  })

  // it stayed on "Loading…" for good when its code arrived after the stand-in was drawn, before that was on screen
  it('a screen whose code lands between that draw and the commit is still shown', async () => {
    let land = () => {}
    const Late = lazyScreen(() => new Promise<() => string>((r) => (land = () => r(() => 'the screen'))))
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false) // React's own scheduler, as in the app
    firstScreenDrawn()
    const root = createRoot(document.body)
    root.render(<Suspense />)
    const held = performance.now() + 150 // the hold of lazyScreen: a draw after it is the stand-in's
    const late = [<Late key="late" />, <Busy key="busy" after={held} land={() => land()} />, <i key="more" />]
    startTransition(() => root.render(<Suspense>{late}</Suspense>))
    await screen.findByText('the screen', {}, { timeout: t(5000) })
  })
})
/** The code lands while this draws, long enough that React pauses before it commits. */
function Busy({ after, land }: { after: number; land: () => void }) {
  const now = performance.now()
  if (now > after) land()
  while (performance.now() - now < 20);
  return null
}
