// The rows of older pages stand in boxes of ten, so the browser skips a box at a time and not every row by itself (farRows.ts): with
// thousands of rows, going through them all is what makes a scroll late.
import { type ReactNode, useRef } from 'react'
import { NEWEST } from './farRows.ts'

const ROWS = 10

/** Which box each row stands in; undefined: in none, like all that is new. */
type Boxes = Map<string, number | undefined>
type Rows = { key: string; card?: unknown }[]

/**
 * A row gets its box when it is first seen and keeps it, because a row that changes its box is drawn anew: what was opened in it folds,
 * and a sound in it stops. The rows of a box always follow each other. A card whose message is not loaded yet gets none: it stands
 * before the first message until older ones come in between.
 */
function boxRows(rows: Rows, known: Boxes): Boxes {
  const out: Boxes = new Map()
  const closed = new Set<number>()
  let next = Math.max(0, ...[...known.values()].map((box) => box ?? 0)) + 1
  let box: number | undefined
  let size = 0
  rows.forEach(({ key, card }, i) => {
    const after = rows[i + 1]?.key
    const inside = box !== undefined && after !== undefined && known.get(after) === box
    let mine = known.get(key)
    if (inside) mine = box
    else if (!known.has(key) && !card && i < rows.length - NEWEST)
      mine = box !== undefined && size < ROWS ? box : next++
    if (mine !== undefined && closed.has(mine)) mine = next++
    if (mine !== box) {
      if (box !== undefined) closed.add(box)
      box = mine
      size = 0
    }
    size++
    out.set(key, mine)
  })
  return out
}

export function useRowBoxes(threadId: string, rows: Rows): Boxes {
  const last = useRef<{ threadId: string; rows: unknown; boxes: Boxes }>(undefined)
  if (last.current?.rows !== rows || last.current.threadId !== threadId) {
    const known: Boxes = last.current?.threadId === threadId ? last.current.boxes : new Map()
    last.current = {
      threadId,
      rows,
      boxes: boxRows(rows, known),
    }
  }
  return last.current.boxes
}

/** The rows as `draw` makes them, those of a box in their box. */
export function inBoxes<R extends { key: string }>(rows: R[], boxes: Boxes, draw: (row: R) => ReactNode): ReactNode[] {
  const out: ReactNode[] = []
  for (let i = 0; i < rows.length; ) {
    const box = boxes.get((rows[i] as R).key)
    const inside: ReactNode[] = []
    do inside.push(draw(rows[i++] as R))
    while (box !== undefined && i < rows.length && boxes.get((rows[i] as R).key) === box)
    if (box === undefined) out.push(...inside)
    else
      out.push(
        <div key={`box-${box}`} className="relative">
          <div data-box>{inside}</div>
          <div className="sr-only" hidden />
        </div>,
      )
  }
  return out
}
