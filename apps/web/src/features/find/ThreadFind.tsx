// Ported from t3code apps/web/src/components/chat/ThreadFindBar.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// With useThreadFindNavigation.ts and threadFind.ts beside it.
//
// Find inside the open conversation. The matches are the ones drawn in the chat; the Mac's own search says whether older messages
// hold more, and those pages are loaded into the chat like any scroll-back, so nothing here leaves the conversation.
import { ownValue } from '@talos-app/protocol'
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { isImeKey, reactEscapeIntent } from '../../ui/keys.ts'
import { styleHookSingleton } from '../../ui/styleSingleton.ts'
import { MIN_CHARS } from '../search/logic.ts'
import { type SearchHitsState, useSearchHits } from '../search/useSearchHits.ts'
import { FindBar } from './FindBar.tsx'
import { findWords } from './findWords.ts'
import highlights from './highlights.css?inline'
import {
  clearPaint,
  collectMatches,
  type FindMatch,
  macQuery,
  nearestMatch,
  paintMatches,
  revealMatch,
  ruledOut,
} from './matches.ts'

/** How a request for one page of older messages ended. */
export type OlderPage = 'loaded' | 'failed'

/** What ThreadScreen hands the timeline while the bar is open. */
export type FindRequest = {
  /** Bumped by each press of the shortcut: an open bar takes the focus and selects its words again. */
  ask: number
  /** The phone: the element in the header's place that holds the bar. Null in a wide window, where it lies over the chat. */
  host: HTMLElement | null
  phone: boolean
  /** Opened from a search result: the words it was found by, and the message to stand on. */
  words?: string
  target?: string
  onClose: () => void
}

/** Pages of older messages one press may load. A very long conversation says so and waits for the next press. */
const MAX_PAGES = 20
/** A reply streams many changes a second: look again at most this often. */
const RESCAN_MS = 100

const painted = () => new Promise<void>((done) => requestAnimationFrame(() => done()))

// Bare highlight rules cost style work on every message, even with no ranges registered.
const useHighlightStyles = styleHookSingleton()

export function ThreadFind({
  threadId,
  request,
  scrollRef,
  hasMore,
  loadOlder,
  onMoved,
}: {
  threadId: string
  request: FindRequest
  scrollRef: React.RefObject<HTMLDivElement | null>
  /** The Mac may hold messages older than the ones in the chat. */
  hasMore: boolean
  loadOlder: () => Promise<OlderPage>
  /** The chat was scrolled to a match. */
  onMoved: (el: HTMLDivElement) => void
}) {
  useHighlightStyles(highlights)
  const { onClose } = request
  const client = useTalosClient()
  const [text, setText] = useState(request.words ?? '')
  const target = useRef(request.target)
  const q = text.trim()
  const enough = q.length >= MIN_CHARS
  const { state: found, submit } = useSearchHits(enough ? macQuery(q) : '', {
    threadId,
    limit: 50,
    sort: 'newest',
    preview: false,
  })
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const [view, setView] = useState<{ matches: FindMatch[]; active: FindMatch | undefined }>({
    matches: [],
    active: undefined,
  })
  const [older, setOlder] = useState<'idle' | 'loading' | 'failed' | 'far'>('idle')
  const input = useRef<HTMLInputElement>(null)
  // what the steps below read after an await: always the newest, never the render they started in
  const now = useRef({ q, view, found, hasMore, loadOlder, onMoved, older })
  Object.assign(now.current, { q, found, hasMore, loadOlder, onMoved })
  /** Bumped when the words change or the bar goes: an older-messages walk that finds it changed stops. */
  const walk = useRef(0)

  const show = useCallback((matches: FindMatch[], active: FindMatch | undefined) => {
    now.current.view = { matches, active }
    setView(now.current.view)
    paintMatches(matches, active)
  }, [])
  const mark = useCallback((to: typeof older) => {
    now.current.older = to
    setOlder(to)
  }, [])
  const goTo = useCallback(
    (match: FindMatch | undefined, matches: FindMatch[]) => {
      const el = scrollRef.current
      show(matches, match)
      if (el && match && revealMatch(match, el)) now.current.onMoved(el)
    },
    [scrollRef, show],
  )
  const scan = useCallback(() => {
    const el = scrollRef.current
    return el && now.current.q.length >= MIN_CHARS ? collectMatches(el, now.current.q) : []
  }, [scrollRef])
  /** The chat changed under the bar: find the same matches again without moving. With none before, go to the first one there is. */
  const rescan = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const was = now.current.view.active
    const matches = scan()
    const same =
      was && (matches.find((m) => m.row === was.row && m.n === was.n) ?? nearestMatch(matches, was.range, el))
    if (same || matches.length === 0) show(matches, same)
    else goTo(nearestMatch(matches, undefined, el), matches)
  }, [scan, show, goTo, scrollRef])

  useLayoutEffect(() => {
    input.current?.focus()
    if (request.ask > 0) input.current?.select()
  }, [request.ask])

  // New words: start from the match we were on, so typing one more letter stays put, or else from what is on screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `q` is the trigger; `scan` reads it
  useLayoutEffect(() => {
    walk.current++
    mark('idle')
    const el = scrollRef.current
    const matches = scan()
    const wanted = target.current
    target.current = undefined
    const hit = wanted ? matches.find((m) => m.row === wanted) : undefined
    if (hit || !wanted)
      return goTo(hit ?? (el ? nearestMatch(matches, now.current.view.active?.range, el) : undefined), matches)
    // the Mac matches words in any order, the bar the phrase as typed: stand on the message itself then
    show(matches, undefined)
    const node = el?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(wanted)}"]`)
    if (!el || !node) return
    node.scrollIntoView({ block: 'center' })
    node.classList.add('highlight-pulse')
    now.current.onMoved(el)
  }, [q, scan, goTo, show, mark, scrollRef])

  // A reply streams, a message arrives, older ones load.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const seen = new MutationObserver(() => {
      timer ??= setTimeout(() => {
        timer = undefined
        if (now.current.older !== 'loading') rescan() // the walk below looks for itself, and once more as it ends
      }, RESCAN_MS)
    })
    seen.observe(el, { childList: true, subtree: true, characterData: true })
    return () => {
      seen.disconnect()
      clearTimeout(timer)
    }
  }, [rescan, scrollRef])

  useEffect(
    () => () => {
      walk.current++
      clearPaint()
    },
    [],
  )

  /** A message the Mac found that is not in the chat yet and may hold the words as typed. A file's name or an old transcript is not text drawn in the chat. */
  const waitsOlder = useCallback(
    (state: SearchHitsState): boolean => {
      if (state.kind !== 'done' || state.offline) return false
      const here = new Set((ownValue(client.store.getState().messages, threadId) ?? []).map((m) => m.id))
      return state.hits.some(
        (h) =>
          (h.match_in === 'text' || h.match_in === 'card') && !here.has(h.message_id) && !ruledOut(h, now.current.q),
      )
    },
    [client, threadId],
  )
  const moreOlder = useCallback(() => {
    const { found: state, hasMore: more } = now.current
    return more && (waitsOlder(state) || (state.kind === 'done' && !state.offline && state.more !== undefined))
  }, [waitsOlder])

  /** Loads older messages into the chat until one of them holds the words, and stops on the newest of those. */
  const walkOlder = useCallback(async () => {
    const mine = ++walk.current
    const held = () => ownValue(client.store.getState().messages, threadId) ?? []
    const first = held().reduce((n, m) => Math.min(n, m.seq ?? n), Number.POSITIVE_INFINITY)
    const stop = (as: 'failed' | 'far') => {
      mark(as)
      rescan() // what arrived meanwhile
    }
    mark('loading')
    for (let page = 0; page < MAX_PAGES && moreOlder(); page++) {
      const state = now.current.found
      if (!waitsOlder(state) && state.kind === 'done' && state.more) {
        await state.more()
        await painted()
        if (mine !== walk.current) return
        const next = now.current.found
        if (next.kind !== 'done' || next.pageError) return stop('failed')
        continue
      }
      const page_ = await now.current.loadOlder()
      await painted()
      if (mine !== walk.current) return
      const matches = scan()
      // older than all that was here: a message that arrived meanwhile is new too, but at the other end
      const before = new Set(held().flatMap((m) => (m.seq !== undefined && m.seq < first ? [m.id] : [])))
      const fresh = matches.filter((m) => before.has(m.row)).at(-1)
      if (fresh) {
        mark('idle')
        return goTo(fresh, matches)
      }
      if (page_ === 'failed') return stop('failed')
    }
    if (moreOlder()) return stop('far')
    mark('idle')
    // nothing older after all: go round to the newest match, as a step past the first one does
    const matches = scan()
    goTo(matches.at(-1), matches)
  }, [client, threadId, mark, moreOlder, waitsOlder, scan, rescan, goTo])

  // Nothing in the chat but the Mac found some further back: go there without another press. `found` changes only with an answer
  // for the words it was asked, so this never acts on the words typed before. Before the paint: no flash of "Keep looking".
  useLayoutEffect(() => {
    if (found.kind !== 'done' || now.current.older !== 'idle' || now.current.view.matches.length > 0) return
    rescan() // one may have come since the last look
    if (now.current.view.matches.length === 0 && moreOlder()) void walkOlder()
  }, [found, moreOlder, walkOlder, rescan])

  const at = view.active ? view.matches.indexOf(view.active) : -1
  const total = view.matches.length
  const further = moreOlder()
  const loading = older === 'loading'
  // at the first match, before the Mac has said whether there is more above
  const unsureAt = (place: number) => place <= 0 && hasMore && found.kind === 'loading'
  const unsure = unsureAt(at)
  // A press goes by the chat as it stands now. What this render drew may be behind it: the chat can have changed since, and
  // the bar can have looked again without being drawn yet.
  const step = (by: 1 | -1) => {
    if (now.current.older === 'loading') return
    const had = now.current.view.active
    rescan()
    const { matches, active } = now.current.view
    if (!had && active) return // the first match only just came, and the look went to it
    const place = active ? matches.indexOf(active) : -1
    if (by < 0 && place <= 0) {
      if (unsureAt(place)) return
      if (moreOlder()) return void walkOlder()
    }
    if (matches.length > 0) goTo(matches[(place + by + matches.length) % matches.length], matches)
  }

  const words = findWords({ q, enough, older, hasMore, found, macOnline, total, at, further })

  const onKeyDown = (e: KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return
    if (e.key === 'Enter' && e.target === input.current) {
      e.preventDefault()
      e.stopPropagation()
      submit()
      return step(e.shiftKey ? -1 : 1)
    }
    // one press closes it, words or not, as in a browser; held keys and input methods follow the app's rule (ui/keys.ts)
    const intent = reactEscapeIntent(e, '')
    if (intent === 'ignore') return
    e.preventDefault()
    e.stopPropagation()
    if (intent === 'close') onClose()
  }

  const { phone, host } = request
  const bar = (
    <FindBar
      phone={phone}
      inputRef={input}
      text={text}
      onText={setText}
      words={words}
      loading={loading}
      noBack={loading || unsure || (total === 0 && !further)}
      noNext={loading || total === 0}
      // older far or failed comes with a button, also when newer messages had matches
      line={words.again !== '' || (total === 0 && words.note !== '' && !loading)}
      onKeyDown={onKeyDown}
      onStep={step}
      onOlder={() => void walkOlder()}
      onClose={onClose}
    />
  )
  if (!phone) return bar
  return host ? createPortal(bar, host) : null
}
