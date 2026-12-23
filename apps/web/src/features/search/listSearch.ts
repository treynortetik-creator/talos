// The thread list's search (the sidebar and the phone menu) is local state that a hit closes. Its query is parked in memory
// under the history entry the hit was opened from, so Back from the message finds the results again. The entry itself is never
// replaced: that would give it a new key, and the Search page keeps its own words and filters by that key (searchEntry.ts).
import { type ContextType, useContext, useEffect, useRef } from 'react'
import { UNSAFE_NavigationContext, useLocation, useNavigationType } from 'react-router'

/** One search, from the magnifier to its cross. All the entries its hits were opened from share it, so closing ends them all. */
export type ListSearchRun = { ended: boolean }
export type ParkedListSearch = { query: string; run: ListSearchRun }

type Navigator = ContextType<typeof UNSAFE_NavigationContext>['navigator']
let entries = new WeakMap<Navigator, Map<string, ParkedListSearch>>()

/** Sign-out: nothing the last owner searched for comes back. */
export function resetListSearches(): void {
  entries = new WeakMap()
}

/** Parks a search in the entry on screen, in place of an older one. */
export function useParkListSearch() {
  const { key } = useLocation()
  const { navigator } = useContext(UNSAFE_NavigationContext)
  return (parked: ParkedListSearch) => {
    const saved = entries.get(navigator) ?? new Map<string, ParkedListSearch>()
    entries.set(navigator, saved.set(key, parked))
  }
}

/** The search last parked in the entry on screen, also when it has ended since. */
export function useParkedListSearch(): ParkedListSearch | undefined {
  const { key } = useLocation()
  const { navigator } = useContext(UNSAFE_NavigationContext)
  return entries.get(navigator)?.get(key)
}

/** Runs when Back or Forward lands on an entry with a parked search that the owner has not closed. */
export function useListSearchReturn(enabled: boolean, onReturn: (parked: ParkedListSearch) => void) {
  const location = useLocation()
  const navigation = useNavigationType()
  const parked = useParkedListSearch()
  const seen = useRef(location)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new location counts, seen with that render's values
  useEffect(() => {
    if (seen.current === location) return
    seen.current = location
    if (enabled && navigation === 'POP' && parked && !parked.run.ended) onReturn(parked)
  }, [location])
}
