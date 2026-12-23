// Fetches screen code before it is asked for: the first screen's while the sign-in check is still out (they used to run one
// after the other), and the rest once the app is idle, so a switch between threads does not wait for code.
import { whenIdle } from '../look/loadStage.ts'

type Load = () => Promise<unknown>

const threadList: Load = () => import('../threads/ThreadList.tsx')
const cards: Load = () => import('../cards/index.tsx')
const inbox: Load = () => import('../inbox/index.tsx')
const context: Load = () => import('../search/index.tsx')
const overview: Load = () => import('../threads/overview/ThreadOverview.tsx')

/** The code the first screen at `pathname` needs beyond the entry script. Other screens load when they are drawn. */
export function firstScreenLoads(pathname: string): Load[] {
  // "/" leads to the main thread: the thread screen is in the entry script, its cards are not
  if (pathname === '/') return [cards]
  if (pathname === '/threads') return [threadList]
  if (pathname.startsWith('/card/')) return [cards]
  if (pathname === '/t/inbox') return [inbox]
  if (/^\/t\/[^/]+\/overview$/.test(pathname)) return [overview]
  return []
}

/** Everything a tap on a thread, a card can land on. */
export const THREAD_LOADS: readonly Load[] = [threadList, cards, inbox, context, overview]

// A failed fetch here is nobody's error: the screen asks again when it is drawn, and that one is reported.
const quietly = (load: Load) => void load().catch(() => {})

export function prefetchFirstScreen(pathname: string): void {
  for (const load of firstScreenLoads(pathname)) quietly(load)
}

/** Returns the cancel. */
export function prefetchThreadScreens(loads: readonly Load[] = THREAD_LOADS): () => void {
  return whenIdle(() => {
    if (navigator.onLine) for (const load of loads) quietly(load)
  }, 1500)
}
