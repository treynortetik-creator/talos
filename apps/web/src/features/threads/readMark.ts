// While a message is read aloud, the paragraph being read has a warm background and the thread moves along with it. The Mac says
// which line of the message each piece of audio reads and about when (`marks` on speak.result); the voice gives no times for single
// words, so it is never finer than a paragraph. Without marks (an older Mac or server) nothing is marked and nothing moves.
//
// The thread moves only for a message whose Listen or Resume was pressed on this screen, and only until the person scrolls. Its
// place at the end is the timeline's (Timeline.tsx): useThreadReading lends it out through the same flags and gives it back.
import { createContext, type RefObject, useContext, useEffect, useRef, useState } from 'react'
import { editingInside } from '../../lib/keyboardViewport.ts'
import { parseMarkdown } from '../../lib/markdown.ts'
import { restartWaits } from '../../lib/pressArm.ts'
import { audioPlayer, useAudio } from './audioPlayer.ts'
import { movedByLayout } from './jumpToLatest.ts'
import { OWNER_SCROLL_MS, ownerScrolledAt, placesAsked } from './ownerScroll.ts'
import { speakKey, speakMarks } from './speak.ts'

/** Paused this long, the mark goes. It is back with Resume. */
const PAUSED_MS = 60_000

/** The longest a glide of ours runs, with room for a busy computer. */
const GLIDE_MS = 1500

const BLOCKS = 'p, h1, h2, h3, h4, h5, h6, li, tr, pre'
const BLOCK_TAGS = new Set(BLOCKS.split(', '))

/** The innermost block of the drawn message `box` that holds line `line` of its text. None when the two do not line up. */
function blockAt(box: HTMLElement, text: string, line: number): HTMLElement | undefined {
  const spans = parseMarkdown(text).filter(
    (t) =>
      t.map && t.nesting >= 0 && !t.hidden && (BLOCK_TAGS.has(t.tag) || t.type === 'fence' || t.type === 'code_block'),
  )
  // The message itself draws no <div>: what sits in one was put there later (a diagram, a Run button and its output).
  const drawn = [...box.querySelectorAll<HTMLElement>(BLOCKS)].filter((el) => {
    const div = el.closest('div')
    return div === box || div?.hasAttribute('data-md-chunk')
  })
  if (drawn.length !== spans.length) return undefined
  return drawn[spans.findLastIndex(({ map }) => map && map[0] <= line && line < map[1])]
}

/** The line of message `id` being read now. */
function lineRead(id: string): number | undefined {
  const s = audioPlayer.state()
  if (s.item?.key !== speakKey(id) || s.failed) return undefined
  const { part, share } = audioPlayer.place()
  const marks = speakMarks(id)?.[part]
  return (marks?.findLast((m) => m.at <= share) ?? marks?.[0])?.line
}

/** All of `el` is in the view, or its start is there when it is too tall to fit. A part of it at the edge does not count. */
function inView(el: HTMLElement, scroller: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  const v = scroller.getBoundingClientRect()
  const fits = r.height < v.height * 0.75
  return r.top >= v.top && (fits ? r.bottom <= v.bottom : r.top <= v.top + v.height / 4)
}

/** What a message tells its thread about being read aloud. */
type ReadAlong = {
  /** Listen or Resume was pressed on message `id`. */
  press: (id: string) => void
  /** The mark of message `id` is on `el` now (`moved`: on another paragraph than before), or nowhere. */
  mark: (id: string, el: HTMLElement | null, moved?: boolean) => void
  /** Message `id` is no longer read (its end, a stop, a failure), or `paused` so long that its mark went. */
  over: (id: string, paused?: boolean) => void
}
const Ctx = createContext<ReadAlong | null>(null)
export const ReadAlongProvider = Ctx.Provider
export const useReadAlong = (): ReadAlong | null => useContext(Ctx)

/**
 * How a thread moves along with the paragraph being read. While it is away from its end for that it is held like a thread the owner
 * scrolled up (`leftEnd`), so nothing else moves it; the difference is `home`: it was at its end when Listen was pressed, and goes
 * back there when the reading is over or something new arrives. The owner's first scroll after the press ends all of it.
 */
export function useThreadReading(view: {
  scrollRef: RefObject<HTMLDivElement | null>
  stick: RefObject<boolean>
  leftEnd: RefObject<boolean>
  held: RefObject<boolean>
  finger: RefObject<boolean>
  findOpen: RefObject<boolean>
  pinToBottom: (el: HTMLDivElement) => void
}) {
  // `since`: only a scroll by hand after it counts. `to`: where the reading last took the thread.
  const now = useRef<{ id: string; home: boolean; places: number; since: number; to?: number | undefined } | null>(null)
  const glideAt = useRef(Number.NEGATIVE_INFINITY)
  const drawn = useRef<{ id: string; el: HTMLElement } | null>(null)
  const size = useRef({ scrollHeight: 0, clientHeight: 0 })
  const latest = useRef(view)
  latest.current = view
  const [reading] = useState(() => {
    const following = () => (now.current?.places === placesAsked() ? now.current : null)
    const noteSize = ({ scrollHeight, clientHeight }: HTMLElement) => (size.current = { scrollHeight, clientHeight })
    /** The thread is away from its end only because of the reading. */
    const awayForIt = () => Boolean(following()?.home && latest.current.leftEnd.current)
    const goHome = () => {
      const { scrollRef, leftEnd, stick, finger, findOpen, pinToBottom } = latest.current
      const el = scrollRef.current
      if (!el || !awayForIt() || findOpen.current || editingInside(el)) return
      leftEnd.current = false
      stick.current = true
      if (finger.current) return // the lift takes it there
      pinToBottom(el)
      restartWaits()
    }
    const goToMark = () => {
      const { scrollRef, leftEnd, stick, held, finger, findOpen } = latest.current
      const box = scrollRef.current
      const f = following()
      const el = drawn.current?.el
      if (!box || !el || f?.id !== drawn.current?.id || !f || inView(el, box)) return
      if (finger.current || findOpen.current || editingInside(box)) return
      const at = performance.now()
      if (ownerScrolledAt() > Math.max(f.since, at - OWNER_SCROLL_MS)) return // the wheel still turns, at the end where it moves nothing
      const r = el.getBoundingClientRect()
      const v = box.getBoundingClientRect()
      const above = r.height < v.height * 0.75 ? v.height * 0.2 : 12
      const to = Math.max(0, Math.min(box.scrollTop + r.top - v.top - above, box.scrollHeight - box.clientHeight))
      if (Math.abs(to - box.scrollTop) <= 1) return
      Object.assign(f, { to, since: at })
      noteSize(box)
      leftEnd.current = true
      stick.current = false
      held.current = false
      const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
      if (!still) glideAt.current = at
      box.scrollTo({ top: to, behavior: still ? 'auto' : 'smooth' })
    }
    const messages: ReadAlong = {
      press: (id) => {
        const home = !latest.current.leftEnd.current || awayForIt()
        now.current = { id, home, places: placesAsked(), since: performance.now() }
        if (latest.current.scrollRef.current) noteSize(latest.current.scrollRef.current)
        goToMark()
      },
      mark: (id, el, moved) => {
        drawn.current = el && { id, el }
        if (moved) goToMark()
      },
      over: (id, paused = false) => {
        if (now.current?.id !== id) return
        goHome()
        if (!paused) now.current = null
      },
    }
    return {
      messages,
      awayForIt,
      /** On its way to the mark: at the first step it still stands at the end. */
      gliding: () => following()?.to !== undefined,
      /**
       * A glide may still be running, and no scroll by hand has ended it. Chromium goes on with its last steps after the thread was put
       * at its end (a new reply, a stop, Jump), so a thread that belongs there is put back until this is false.
       */
      glideRunsOn: () => performance.now() - glideAt.current < GLIDE_MS && ownerScrolledAt() <= glideAt.current,
      /** Something new came in below: the end wins, and the reading no longer moves the thread. */
      arrived: () => {
        const { leftEnd, stick } = latest.current
        if (leftEnd.current && !stick.current && !awayForIt()) return // a reader further up stays, and so does the reading
        goHome()
        now.current = null
      },
      /** The view moved from `from` to where `el` is now. True: the reading or the page did that. False: the owner, and the reading lets go. */
      moved: (el: HTMLElement, from: number, byPage: (px: number) => boolean): boolean => {
        const was = size.current
        noteSize(el)
        const f = following()
        if (!f || el.scrollTop === from) return false
        const { to } = f
        const onTheWay = to !== undefined && Math.abs(to - el.scrollTop) <= Math.abs(to - from)
        const byHand = ownerScrolledAt() > Math.max(f.since, performance.now() - OWNER_SCROLL_MS)
        if (!byHand && (onTheWay || movedByLayout(was, el) || byPage(Math.abs(el.scrollTop - from)))) return true
        now.current = null
        return false
      },
    }
  })
  return reading
}

/** Marks the paragraph of message `id` being read in `box`, where `text` is drawn as `html`. */
export function useReadMark(box: RefObject<HTMLElement | null>, html: string, text: string, id?: string): void {
  const along = useReadAlong()
  const line = useAudio(() => (id === undefined ? undefined : lineRead(id)))
  const paused = useAudio(() => line !== undefined && !audioPlayer.active())
  const [gone, setGone] = useState(false)
  useEffect(() => {
    setGone(false)
    if (!paused || id === undefined) return
    const t = setTimeout(() => {
      setGone(true)
      along?.over(id, true)
    }, PAUSED_MS)
    return () => clearTimeout(t)
  }, [paused, id, along])
  const before = useRef<number>(undefined)
  // biome-ignore lint/correctness/useExhaustiveDependencies: html changes when the message is drawn anew, and the mark goes with the old one
  useEffect(() => {
    const el =
      box.current && id !== undefined && line !== undefined && !gone ? blockAt(box.current, text, line) : undefined
    const moved = before.current !== line
    before.current = el ? line : undefined
    if (!el || id === undefined) return
    el.setAttribute('data-reading', '')
    along?.mark(id, el, moved)
    return () => {
      el.removeAttribute('data-reading')
      along?.mark(id, null)
    }
  }, [box, html, text, id, line, gone, along])
}
