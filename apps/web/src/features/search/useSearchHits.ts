// The search the thread list runs in place: the same backend and the same offline fallback as the /search screen, for every
// thread, best match first. A debounced query in, hits and a status out.
import { SEARCH_LIMITS, type SearchHitT } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { SearchFallbackError, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { DEBOUNCE_MS, filtersFor, MIN_CHARS, searchCached } from './logic.ts'

export type SearchHitsState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'done'
      hits: SearchHitT[]
      total: number
      offline: boolean
      /** Why the device copy is shown, when the Mac's request failed. */
      reason?: SearchFallbackError['reason']
      /** The Mac's index is still building or stale, so results may be missing. */
      indexing?: boolean
      more?: () => void | Promise<void>
      paging?: boolean
      refresh?: boolean
      pageError?: string
    }
  | { kind: 'error'; message: string }

const PAGE = 20

/** `threadId` limits the search to one thread; `limit` is the page size (20 for the sidebar's short list); best match first unless `sort` says newest. */
export function useSearchHits(
  text: string,
  opts: { threadId?: string; limit?: number; sort?: 'relevance' | 'newest' } = {},
): SearchHitsState {
  const threadId = opts.threadId ?? ''
  const limit = opts.limit ?? PAGE
  const sort = opts.sort ?? 'relevance'
  const client = useTalosClient()
  const feature = useFeature('search/1')
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const socketOnline = useTalos((s) => s.connection === 'online')
  const cached = useTalos((s) => s.messages)
  const [state, setState] = useState<SearchHitsState>({ kind: 'idle' })
  const gen = useRef(0)
  const remoteQuery = useRef<{ q: string; threadId: string; limit: number } | null>(null)
  // the cached messages change as replies arrive; only a new query or a change of Mac starts a search
  const cachedRef = useRef(cached)
  cachedRef.current = cached
  const q = text.trim()
  const previous = remoteQuery.current
  const hasRemote = previous?.q === q && previous.threadId === threadId && previous.limit === limit
  // Keep the current remote pages and cursor during a disconnect. Queries started offline still refresh on reconnect.
  const offline = (!socketOnline || !macOnline || feature === 'needs_mac') && !hasRemote

  // biome-ignore lint/correctness/useExhaustiveDependencies: `client` and the refs are stable; only the query and the Mac start a search
  useEffect(() => {
    const mine = ++gen.current
    remoteQuery.current = null
    if (q.length < MIN_CHARS) {
      setState({ kind: 'idle' })
      return
    }
    setState({ kind: 'loading' })
    const filters = filtersFor({ threadId, from: 'any', hasFile: false, range: 'any' }, Date.now())
    const local = (reason?: SearchFallbackError['reason']) => {
      // count every cached match, then show one page of them
      const all = searchCached(cachedRef.current, q, filters, sort, Number.POSITIVE_INFINITY)
      let shown = limit
      const view = (): SearchHitsState => ({
        kind: 'done',
        hits: all.slice(0, shown),
        total: all.length,
        offline: true,
        ...(shown < all.length
          ? {
              more: () => {
                if (mine !== gen.current) return
                shown += limit
                setState(view())
              },
            }
          : {}),
        ...(reason ? { reason } : {}),
      })
      return view()
    }
    const t = setTimeout(async () => {
      try {
        if (offline) return setState(local())
        if (!client.search) throw new TalosClientError('search_unavailable', 'Search is not available in this build.')
        const search = client.search
        const request = (cursor: string | null) => search.search({ q, filters, sort, cursor, limit })
        const first = await request(null)
        if (mine !== gen.current) return
        remoteQuery.current = { q, threadId, limit }
        let page = first
        let hits = first.hits
        let pending = false
        let refresh = false
        const show = (pageError?: string) =>
          setState({
            kind: 'done',
            hits,
            total: page.totalEstimate,
            offline: false,
            ...(page.index !== 'ready' ? { indexing: true } : {}),
            ...(page.nextCursor || refresh ? { more, paging: pending, refresh } : {}),
            ...(pageError ? { pageError } : {}),
          })
        const more = async () => {
          if (pending || (!page.nextCursor && !refresh) || mine !== gen.current) return
          const cursor = page.nextCursor
          pending = true
          show()
          try {
            const next = await request(cursor)
            if (mine !== gen.current) return
            page = next
            if (cursor === null) hits = next.hits
            else {
              const seen = new Set(hits.map((hit) => hit.message_id))
              hits = [...hits, ...next.hits.filter((hit) => !seen.has(hit.message_id))]
            }
            // Relevance cursors are offsets into live results. A new match can move an earlier hit into this page. The ranked
            // pages stop at the relevance cap while the total counts every match (#1834): only fewer hits than both is a change.
            refresh =
              cursor !== null &&
              !next.nextCursor &&
              hits.length < Math.min(next.totalEstimate, SEARCH_LIMITS.relevanceCap)
            pending = false
            show(refresh ? 'Search results changed while you were reading. Refresh to search again.' : undefined)
          } catch (e) {
            if (mine !== gen.current) return
            pending = false
            // the Mac dropped the ranking this cursor belongs to: retrying the cursor cannot work, so offer a fresh search
            if (cursor !== null && e instanceof TalosClientError && e.code === 'bad_query') {
              page = { ...page, nextCursor: null }
              refresh = true
              return show('Search results changed while you were reading. Refresh to search again.')
            }
            show(refresh ? 'Could not refresh results. Try again.' : 'Could not load more results. Try again.')
          }
        }
        show()
      } catch (e) {
        if (mine !== gen.current) return
        if (e instanceof TalosClientError && e.code === 'mac_offline')
          return setState(local(e instanceof SearchFallbackError ? e.reason : undefined))
        setState({
          kind: 'error',
          message: e instanceof TalosClientError && e.message ? e.message : 'Search failed. Try again.',
        })
      }
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(t)
      gen.current++
    }
  }, [q, offline, threadId, limit, sort])

  return state
}
