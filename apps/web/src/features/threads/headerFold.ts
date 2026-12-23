// How much of the wide thread header moves into its "..." menu, so the header is one row (#2350). Each step takes away what the
// menu can offer instead, and the thread name is the last thing to give way. The room each step needs is added up from what
// the header shows now: the status word is measured, since "Not connected" is three times as wide as "Idle" and a theme can
// change the font.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { TEXT_SIZE_PERCENT, useTextSize } from '../../lib/theme.ts'

/** 0: everything shows. 1: the panes and the chat width are in the menu. 2: so is Browse turns (the marks beside the
 *  conversation still jump to a turn). 3: a tablet's Library icon and the thread's picture go too. 4: the status is only its
 *  mark, or the count of waiting cards alone (the words are still read out). 5: no row fits the name beside the usage chip, so
 *  the header starts under the chip and may wrap. */
export type HeaderFold = 0 | 1 | 2 | 3 | 4 | 5

/** What the header shows, in pixels at the Default text size. */
export interface HeaderNeeds {
  /** How many pane buttons this screen has; null on a tablet, which has only Library. */
  panes: number | null
  /** Cards wait for the owner: the count shows. */
  hasCount: boolean
  /** The agent's status line shows too, at least as an icon. */
  hasLabel: boolean
  /** The thread's own session is what the status shows: a pill even without its word. */
  hasSession: boolean
  /** The status pill with its word. */
  status: number
  /** The least width of the thread name (6ch). */
  name: number
}

/** Until the words are measured: "Idle" in its pill, and 6ch of the display font. */
const IDLE_PILL_PX = 72
const NAME_PX = 92
/** What a pill holds beside its word: the mark, the gap, the padding and the border. */
const PILL_REST_PX = 44

const GAP_PX = 12
/** The header's left padding and the thread menu's button. */
const ENDS_PX = 64
/** Left free at steps 2 and 3, so a short name is not cut while there is something left to fold. */
const SLACK_PX = 48
/** One icon button with its gap: a tablet's Library, Browse turns, the width control. */
const BUTTON_PX = 48
const PICTURE_PX = 40
const LABEL_ICON_PX = 16
const COUNT_PX = 44
/** One pane button with its name. */
const PANE_BUTTON_PX = 96
/** The least room for steps 1 and 0 whatever the status is, so the buttons do not move with every change of it. */
const BROWSE_ROOM_PX = 450
const HEADER_ROOM_PX = 492
/** Step 4: the menu, 4 px at the left, and beside the name the mark with its gap. */
const TIGHT_ENDS_PX = 48
const TIGHT_MARK_PX = 22
const TIGHT_SESSION_PX = 32

/** `room`: beside the usage chip's usual room. `tightRoom`: beside the chip itself, which hardly grows with the text. */
export function headerFold(room: number, tightRoom: number, has: HeaderNeeds): HeaderFold {
  const count = has.hasCount ? GAP_PX + COUNT_PX : 0
  const word = ENDS_PX + has.name + GAP_PX + has.status + (has.hasLabel ? GAP_PX + LABEL_ICON_PX : 0) + count
  const picture = word + PICTURE_PX + GAP_PX + (has.panes === null ? BUTTON_PX : 0)
  const browse = picture + BUTTON_PX
  // at step 0 the name has 10ch
  const all = browse + (has.name * 4) / 6 + BUTTON_PX + PANE_BUTTON_PX * (has.panes ?? 0)
  if (room >= Math.max(all, HEADER_ROOM_PX + PANE_BUTTON_PX * (has.panes ?? 1))) return 0
  if (room >= Math.max(browse, BROWSE_ROOM_PX)) return 1
  if (room >= picture + SLACK_PX) return 2
  if (room >= word + SLACK_PX) return 3
  const mark = has.hasCount ? COUNT_PX : has.hasSession ? TIGHT_SESSION_PX : TIGHT_MARK_PX
  return tightRoom >= TIGHT_ENDS_PX + has.name + mark ? 4 : 5
}

/** The width kept clear on the right for the usage chip (lib/chatWidth.ts, headerEndPad), at the Default text size. */
const CHIP_ROOM_PX = 128
/** The same at step 4, at every text size: the chip's widest usual words ("ctx not running") at the largest. */
export const TIGHT_CHIP_ROOM_PX = 138

/**
 * Where the focus goes when a sheet closes and what opened it is gone from the header: the button that opens it now, else the
 * menu that lists it.
 */
export const headerOpener = (header: HTMLElement | null, sheet: 'library' | 'session'): HTMLElement | null =>
  header?.querySelector<HTMLElement>(`[data-opens="${sheet}"]`) ??
  header?.querySelector<HTMLElement>('[data-thread-menu]') ??
  null

/** Marks the status word that is measured; it stays in the page, clipped, where only the mark shows. */
export const HEADER_WORD = { 'data-header-word': '' }

const px = (v: string) => Number.parseFloat(v) || 0

/** The width of the word itself, the same whether it is clipped or not. */
function wordWidth(header: HTMLElement): number {
  const word = header.querySelector('[data-header-word]')
  if (!word) return 0
  const range = document.createRange()
  range.selectNodeContents(word)
  return range.getBoundingClientRect?.().width ?? 0
}

/** The least width of the name in ch at a step: more while the header has room to spare. */
export const nameCh = (fold: HeaderFold, hasCount: boolean): 6 | 10 => (fold === 0 && !hasCount ? 10 : 6)

const FIRST = {
  room: Number.POSITIVE_INFINITY,
  tightRoom: Number.POSITIVE_INFINITY,
  status: IDLE_PILL_PX,
  name: NAME_PX,
}

/** `shown` is what the status says now: a new word is measured before it is painted. */
export function useHeaderFold(
  header: HTMLElement | null,
  shown: string,
  has: Omit<HeaderNeeds, 'status' | 'name'>,
): HeaderFold {
  const [size, setSize] = useState(FIRST)
  // the text size is read here: a change that does not resize the header (another window, a setting) re-measures
  const scale = TEXT_SIZE_PERCENT[useTextSize()] / 100
  const fold = headerFold(size.room, size.tightRoom, { ...has, status: size.status, name: size.name })
  const measure = () => {
    // no width: hidden, or not laid out yet. There is nothing to fit, and the last answer stands
    if (!header?.clientWidth) return
    const title = header.querySelector('h1')
    const word = wordWidth(header) / scale
    const name = title ? (px(getComputedStyle(title).minWidth) / scale / nameCh(fold, has.hasCount)) * 6 : 0
    // steps 4 and 5 draw their own right padding; they are only ever reached with the chip in the way
    const chip = fold >= 4 || px(getComputedStyle(header).paddingRight) >= CHIP_ROOM_PX / 2
    const next = {
      room: header.clientWidth / scale - (chip ? CHIP_ROOM_PX : 0),
      tightRoom: (header.clientWidth - (chip ? TIGHT_CHIP_ROOM_PX : 0)) / scale,
      status: word > 0 ? word + PILL_REST_PX : size.status,
      // step 5 may give the name less than 6ch, so there it is not read again
      name: name > 0 ? name : size.name,
    }
    // under a pixel is rounding: following it could flip between two steps for ever
    const same = (Object.keys(next) as Array<keyof typeof next>).every((k) => Math.abs(next[k] - size[k]) < 1)
    if (!same) setSize(next)
  }
  const latest = useRef(measure)
  latest.current = measure
  // biome-ignore lint/correctness/useExhaustiveDependencies: each of these changes what is measured
  useLayoutEffect(() => latest.current(), [header, scale, shown, fold, has.hasCount])
  useEffect(() => {
    if (!header || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => latest.current())
    ro.observe(header)
    // a font that arrives late changes the words, not the header
    const fonts = document.fonts
    const onFonts = () => latest.current()
    fonts?.addEventListener?.('loadingdone', onFonts)
    return () => {
      ro.disconnect()
      fonts?.removeEventListener?.('loadingdone', onFonts)
    }
  }, [header])
  return fold
}
