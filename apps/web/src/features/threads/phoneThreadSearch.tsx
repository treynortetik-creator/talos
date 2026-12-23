// A phone thread's own search: opening and closing it, and the list of turns in it.
import { useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { setCurtainView } from '../curtain/viewMode.ts'
import { useParkedListSearch } from '../search/listSearch.ts'
import { searchOwner, threadSearchMemo } from '../search/ThreadSearchPanel.tsx'

/**
 * Open is a history entry of its own, so Back (the button, the iPhone's swipe) closes it and leaves the chat as it was.
 * One entry reopens one search: a later one of the phone menu (parked in this entry) wins over the panel's.
 */
export function useThreadSearch() {
  const location = useLocation()
  const nav = useNavigate()
  const listSearch = useParkedListSearch()
  const searching = !listSearch && threadSearchMemo(location.state) !== null
  const stepped = useRef<string | null>(null)
  if (stepped.current !== location.key) stepped.current = null
  // one history step per entry: a second tap before the redraw must not add or take another
  const step = (go: () => void) => {
    if (stepped.current === location.key) return
    stepped.current = location.key
    go()
  }
  const openSearch = (words = '') =>
    step(() =>
      nav(location, {
        state: { ...(location.state as object | null), threadSearch: { q: words, all: false, who: searchOwner() } },
      }),
    )
  const closeSearch = () => step(() => nav(-1))
  return { searching, openSearch, closeSearch }
}

/**
 * The search's Conversation tab: Timeline draws its turns into this box (TurnOutline). The raw feed draws no Timeline, so
 * there are no turns to list until the chat is back.
 */
export function SearchTurns(p: { threadId: string; raw: boolean; setHost: (el: HTMLDivElement | null) => void }) {
  if (p.raw)
    return (
      <div className="px-4 py-6 text-text-2">
        <p className="m-0">Turns are in the Chat view.</p>
        <button
          type="button"
          className="min-h-11 text-accent-text underline"
          onClick={(e) => {
            // this button goes away with the switch: the focus stays in the panel, on the open tab
            e.currentTarget
              .closest('[data-testid="thread-search"]')
              ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
              ?.focus()
            setCurtainView(p.threadId, 'chat')
          }}
        >
          Show in Chat view
        </button>
      </div>
    )
  return (
    <>
      <div ref={p.setHost} data-turns="list" className="peer" />
      <p className="m-0 hidden px-4 py-6 text-text-2 peer-empty:block">No messages of yours to jump to yet.</p>
    </>
  )
}
