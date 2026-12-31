// Fetches screen code before it is asked for: the first screen's while the sign-in check is still out (they used to run one
// after the other), and the rest once the app is idle, so a switch between threads does not wait for code.
import type { TalosClient } from '../../lib/client.ts'
import { loadFailedParts } from '../../ui/lazyPanel.tsx'
import { whenIdle } from '../look/loadStage.ts'
import {
  BellList,
  CardView,
  ContextView,
  CurtainSheet,
  EventRow,
  ImageAnnotationDialog,
  InboxScreen,
  ItemSheet,
  SentFiles,
  ThreadEditor,
  ThreadManageList,
  ThreadScreen,
  ThreadSearchPanel,
  ThreadView,
} from '../registry.ts'

type Load = () => Promise<unknown>

const threadList: Load = () => import('../threads/ThreadList.tsx')
const cards: Load = CardView.load
const inbox: Load = () => Promise.all([InboxScreen.load(), EventRow.load()])
const context: Load = ContextView.load
const overview: Load = () => import('../threads/overview/ThreadOverview.tsx')
const thread: Load = () => Promise.all([ThreadScreen.load(), ThreadView.load()])

/** The code the first screen at `pathname` needs beyond the entry script. Other screens load when they are drawn. */
export function firstScreenLoads(pathname: string): Load[] {
  // "/" leads to the main thread
  if (pathname === '/') return [thread, cards]
  if (pathname === '/threads') return [threadList]
  if (pathname.startsWith('/card/')) return [thread, cards]
  if (pathname === '/t/inbox') return [thread, inbox]
  if (/^\/t\/[^/]+\/overview$/.test(pathname)) return [overview]
  if (/^\/t\/[^/]+$/.test(pathname)) return [thread]
  return []
}

/**
 * Everything a tap on a thread, a card can land on, and what opens over a chat. The iPhone app has no service worker: what is
 * not fetched here cannot open there once the signal is gone.
 */
export const THREAD_LOADS: readonly Load[] = [
  thread,
  threadList,
  cards,
  inbox,
  context,
  overview,
  () => import('../threads/NewThreadScreen.tsx'),
  ItemSheet.load,
  () => import('../threads/MermaidBlocks.tsx'),
  ThreadManageList.load,
  ThreadEditor.load,
  ThreadSearchPanel.load,
  SentFiles.load,
  BellList.load,
  CurtainSheet.load,
  ImageAnnotationDialog.load,
  () => import('../../lib/markdownWords.ts'),
]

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

/** What a bad line kept away is fetched each time the connection is back; what is here already costs nothing. */
export function prefetchOnReconnect(client: TalosClient): void {
  let was = client.store.getState().connection
  client.store.subscribe(() => {
    const { connection } = client.store.getState()
    if (connection === was) return
    was = connection
    if (connection !== 'online') return
    prefetchThreadScreens()
    loadFailedParts()
  })
}
