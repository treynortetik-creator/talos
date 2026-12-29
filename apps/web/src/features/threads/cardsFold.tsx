// Cards that wait at the end of a thread stand below every new message, so an answer comes in above them, out of view. When the owner
// sends something they fold into one line, and the thread's end is the answer's end again. The line has no button of a card, so nothing
// that approves can slide under a finger. Only the owner unfolds them: a tap on the line, a link to a card, the bell, or opening the thread.
import type { CardT } from '@talos-app/protocol'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { EDITABLE } from '../../lib/keyboardViewport.ts'
import { IconBell } from '../../ui/icons.tsx'
import { useNowTick } from '../agents/useNowTick.ts'
import { loadEditDraft } from '../cards/editDrafts.ts'
import { cardBackAt, useLocalSnoozed } from '../home/snooze.ts'

type RowIds = { key: string; card?: CardT; message?: { seq?: number | undefined; card_id?: string | undefined } }

/** A card the owner pressed or typed in this recently stays open: they are at it. */
export const AT_IT_MS = 5000

/** The agent stands still until these are answered: a line would make it look stuck. `secret`: the private card for a password. */
const OPEN_KINDS: ReadonlySet<string> = new Set(['dialog', 'permission', 'secret'])
/** An "Allow once" of an ask-first rule is a plain card, but the agent's command waits for it too. */
const asksFirst = (p: unknown) => typeof p === 'object' && p !== null && 'action_rule' in p && Boolean(p.action_rule)
const holdsAgent = (card: CardT | undefined) =>
  card !== undefined && (OPEN_KINDS.has(card.kind) || asksFirst(card.payload))

let opener: ((id: string) => boolean) | null = null
/** For a button elsewhere that goes to card `id`: true when it was folded, and the thread has opened the line and gone to it. */
export const showFolded = (id: string): boolean => opener?.(id) ?? false
/** The thread on screen says how it shows a folded card. */
export function useFoldOpener(show: (id: string) => boolean): void {
  const latest = useRef(show)
  latest.current = show
  useEffect(() => {
    const mine = (id: string) => latest.current(id)
    opener = mine
    return () => {
      if (opener === mine) opener = null
    }
  }, [])
}

const boxOf = (id: string) => document.getElementById(`card-${id}`)

/** Whether something the owner typed in the card has not been sent. */
function hasText(id: string): boolean {
  if (loadEditDraft(id) !== undefined) return true
  const fields = boxOf(id)?.querySelectorAll<HTMLElement>(EDITABLE) ?? []
  return [...fields].some((f) => ('value' in f ? String(f.value) : (f.textContent ?? '')).trim() !== '')
}

type CardsFold = {
  /** The cards the line stands for, in the order they stand in. */
  ids: string[]
  /** The first card that came after the send: it is about the message just sent, so it is not folded and stands below the line. */
  below: string | undefined
  /** Of those, how many are not snoozed: the bell counts the same ones. */
  awake: number
  /** They are drawn: the owner tapped the line, which stays in its place and folds them again. */
  open: boolean
  /** There is a line. Not while the find bar holds the cards open: it could not fold them. */
  line: boolean
  /** The owner has just sent something. */
  fold: () => void
  /** The owner tapped the line. */
  toggle: () => void
}

/**
 * `waiting`: the ids of the cards that wait (waitingCards.ts). `opening` is another value each time the thread, or a card in it, is
 * opened: what was folded before is open then, in the same frame. `finding`: the find bar is open, and looks through the cards too.
 */
export function useCardsFold(
  box: RefObject<HTMLElement | null>,
  rows: readonly RowIds[],
  cards: readonly CardT[],
  waiting: string,
  { opening, finding }: { opening: string; finding: boolean },
): CardsFold {
  const [folded, setFolded] = useState<{
    opening: string
    /** The cards that stood at the end at the send, and those of them that were folded. */
    known: ReadonlySet<string>
    behind: ReadonlySet<string>
    open: boolean
  } | null>(null)
  const touched = useRef(new Map<string, number>())
  useEffect(() => {
    const el = box.current
    if (!el) return
    const note = (e: Event) => {
      const id = e.target instanceof Element ? e.target.closest('[id^="card-"]')?.id.slice('card-'.length) : undefined
      if (id) touched.current.set(id, Date.now())
    }
    const kinds = ['pointerdown', 'keydown', 'input'] as const
    for (const kind of kinds) el.addEventListener(kind, note, { capture: true, passive: true })
    return () => {
      for (const kind of kinds) el.removeEventListener(kind, note, { capture: true })
    }
  }, [box])
  const waits = new Set(waiting.split(' ').filter(Boolean))
  const byId = new Map(cards.map((c) => [c.id, c]))
  // a card with a number of the relay's own is history: a message sent goes below it, so it hides nothing
  const atEnd = rows
    .flatMap((r) => r.card?.id ?? (r.message?.seq === undefined ? r.message?.card_id : undefined) ?? [])
    .filter((id) => waits.has(id))
  const now = folded?.opening === opening ? folded : null
  const ids = now ? atEnd.filter((id) => now.behind.has(id)) : []
  const snoozed = useLocalSnoozed()
  const clock = useNowTick(false)
  const offset = useTalos((s) => s.clockOffset ?? 0)
  return {
    open: now !== null && (now.open || finding),
    line: ids.length > 0 && (now?.open === true || !finding),
    ids,
    awake: ids.filter((id) => {
      const card = byId.get(id)
      return !card || cardBackAt(snoozed, card, clock, clock + offset) === undefined
    }).length,
    below: now ? atEnd.find((id) => !now.known.has(id)) : undefined,
    fold: () => {
      const atIt = (id: string) =>
        Date.now() - (touched.current.get(id) ?? Number.NEGATIVE_INFINITY) < AT_IT_MS ||
        boxOf(id)?.contains(document.activeElement) === true
      const shut = (id: string) => now?.open === false && now.behind.has(id) // behind the line already
      const behind = atEnd.filter((id) => shut(id) || !(holdsAgent(byId.get(id)) || atIt(id) || hasText(id)))
      setFolded(behind.length > 0 ? { opening, known: new Set(atEnd), behind: new Set(behind), open: false } : null)
    },
    toggle: () => {
      if (!now) return
      const behind = now.open ? new Set([...now.behind].filter((id) => !hasText(id))) : now.behind
      setFolded({ ...now, behind, open: !now.open })
    },
  }
}

/**
 * Kept free around the place of the tap. A finger reaches a button about 8 px away, and a card just drawn still slides up by as much
 * (`enter-up`), too little for its buttons to wait again.
 */
const GAP_PX = 24

/**
 * After the line was tapped: no button of a card may lie in the `place` the line had, where the finger still is. A tap there
 * a moment later would answer a card. The view goes up until the place is free.
 */
export function freePlace(box: HTMLElement, place: { top: number; bottom: number }): void {
  const buttons = [...box.querySelectorAll('[id^="card-"] button')]
  // the lowest first: what is moved out of the place goes below it, and what stood above can come into it
  for (const b of buttons.reverse()) {
    const r = b.getBoundingClientRect()
    if (r.height > 0 && r.bottom > place.top - GAP_PX && r.top < place.bottom + GAP_PX)
      box.scrollTop -= place.bottom + GAP_PX - r.top
  }
}

const some = (n: number, what: string) => (n === 1 ? `1 card is ${what}` : `${n} cards are ${what}`)
const words = ({ open, ids, awake }: CardsFold): string => {
  if (open) return ids.length === 1 ? 'Hide the card' : 'Hide the cards'
  return awake > 0 ? some(awake, 'waiting') : some(ids.length, 'snoozed')
}

/** The line at the end of the thread that the waiting cards are folded into. Tapped, it stays where it is and folds them again. */
export function FoldedCards({ fold, onTap }: { fold: CardsFold; onTap: (place: DOMRect) => void }) {
  if (!fold.line) return null
  return (
    <div className="px-4 pt-2 [overflow-anchor:none]">
      <button
        type="button"
        data-testid="folded-cards"
        aria-expanded={fold.open}
        onMouseDown={(e) => e.preventDefault()} // the message box keeps the focus, and a phone its keyboard
        onClick={(e) => onTap(e.currentTarget.getBoundingClientRect())}
        className="flex min-h-11 w-full items-center gap-2 rounded-card border border-line px-3 text-left text-sm text-text-2 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <IconBell width={16} height={16} className="shrink-0" />
        <span className="min-w-0 break-words">{words(fold)}</span>
      </button>
    </div>
  )
}
