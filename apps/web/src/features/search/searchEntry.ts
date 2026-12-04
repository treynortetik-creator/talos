import type { SearchFiltersT } from '@talos-app/protocol'
import { type ContextType, useContext, useLayoutEffect, useState } from 'react'
import { UNSAFE_NavigationContext, useLocation, useNavigationType } from 'react-router'
import type { TimeRange } from './logic.ts'

type SearchFields = {
  q: string
  thread: string
  from: SearchFiltersT['from']
  hasFile: boolean
  range: TimeRange
  sort: 'relevance' | 'newest'
}

type Navigator = ContextType<typeof UNSAFE_NavigationContext>['navigator']
let entries = new WeakMap<Navigator, Map<string, SearchFields>>()
let session = 0

export function resetSearchEntries(): void {
  session++
  entries = new WeakMap()
}

function fieldsFromSearch(search: string): SearchFields {
  const params = new URLSearchParams(search)
  return {
    q: (params.get('q') ?? '').slice(0, 200),
    thread: params.get('thread') ?? '',
    from: 'any',
    hasFile: false,
    range: 'any',
    sort: 'relevance',
  }
}

export function useSearchEntry() {
  const location = useLocation()
  const navigation = useNavigationType()
  const { navigator } = useContext(UNSAFE_NavigationContext)
  const [entry, setEntry] = useState(() => ({
    location,
    fields: entries.get(navigator)?.get(location.key) ?? fieldsFromSearch(location.search),
    session,
  }))

  if (location !== entry.location) {
    const sameSearch =
      navigation === 'REPLACE' &&
      location.pathname === entry.location.pathname &&
      location.search === entry.location.search
    setEntry(sameSearch ? { ...entry, location } : { location, fields: fieldsFromSearch(location.search), session })
  }

  useLayoutEffect(() => {
    // Sign-out may clear the cache while this screen is still mounted.
    if (entry.session !== session) return
    // React Router can reuse its initial key across separate histories.
    let saved = entries.get(navigator)
    if (!saved) {
      saved = new Map()
      entries.set(navigator, saved)
    }
    saved.set(entry.location.key, entry.fields)
  }, [navigator, entry])

  const setFields = (update: (fields: SearchFields) => SearchFields) =>
    setEntry((current) => ({ ...current, fields: update(current.fields) }))
  return [entry.fields, setFields] as const
}
