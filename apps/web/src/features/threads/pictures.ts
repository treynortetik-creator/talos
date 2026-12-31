// The pictures of a chat or a list, one after the other: for the viewer's arrows and swipe, and for the arrow keys on a picture in the
// chat itself. On the screen each one carries its id in `data-picture`.
import type { AttachmentRefT, MessageT } from '@talos-app/protocol'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import type { WaitingFiles } from '../../lib/client.ts'

/** Loads what comes before (-1) or after (1) the pictures there are. False: that failed. Undefined: there is nothing more. */
export type MorePictures = (d: -1 | 1) => Promise<boolean> | undefined

/** This near an end of what is loaded, the next part is asked for. */
const NEAR_END = 2
/** Parts of a chat can hold no picture at all: each step near an end reads on through this many. */
const PARTS = 4
const NO_STEPS = { before: 0, after: 0 }

/** Each picture once, also one that was sent again. */
export const eachOnce = (all: AttachmentRefT[]): AttachmentRefT[] => [
  ...new Map(all.map((a) => [a.media_id, a])).values(),
]

/** The pictures in these messages, without those still on their way from this device. */
export const picturesIn = (messages: MessageT[], waiting: Record<string, WaitingFiles> = {}): AttachmentRefT[] =>
  eachOnce(
    messages.flatMap((m) => (m.attachments ?? []).filter((a) => a.kind === 'image' && !waiting[m.id]?.[a.media_id])),
  )

/** Puts the focus on a picture, in view. */
export function showPicture(el: Element | undefined): void {
  if (!(el instanceof HTMLElement)) return
  el.focus({ preventScroll: true })
  el.scrollIntoView?.({ block: 'nearest' })
}

/** Left and Right on a picture in the chat go to the one before or after it. */
export function pictureKeys(e: KeyboardEvent<HTMLElement>): void {
  const d = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
  if (!d || e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  const all = [...(e.currentTarget.closest('[data-pictures]')?.querySelectorAll('[data-picture]') ?? [])]
  e.preventDefault()
  showPicture(all[all.indexOf(e.currentTarget) + d])
}

/**
 * Loads on near an end of the pictures: one part when the viewer opens there, further only as the owner steps that way. Returns what
 * notes such a step, also one past the end.
 */
export function useMorePictures(at: number, count: number, more: MorePictures | undefined): (d: -1 | 1) => void {
  const [steps, setSteps] = useState(NO_STEPS)
  if (at < 0 && steps !== NO_STEPS) setSteps(NO_STEPS)
  const latest = useRef(more)
  latest.current = more
  const queue = useRef<Promise<void>>(Promise.resolve())
  const before = at >= 0 && at < NEAR_END
  const after = at >= 0 && at >= count - NEAR_END
  useEffect(() => (before ? loadOn(-1, steps.before, latest, queue) : undefined), [before, steps.before])
  useEffect(() => (after ? loadOn(1, steps.after, latest, queue) : undefined), [after, steps.after])
  return (d) => setSteps((s) => (d < 0 ? { ...s, before: s.before + 1 } : { ...s, after: s.after + 1 }))
}

function loadOn(
  d: -1 | 1,
  steps: number,
  more: { current: MorePictures | undefined },
  queue: { current: Promise<void> },
): () => void {
  let live = true
  // one part at a time, whichever way: a list that is loading takes no second ask
  const load = (parts: number) => {
    queue.current = queue.current.then(async () => {
      if (!live || !(await more.current?.(d))) return
      await new Promise((drawn) => setTimeout(drawn)) // `more` is then the one that knows about this part
      if (live && parts > 1) load(parts - 1)
    })
  }
  load(steps ? PARTS : 1)
  return () => {
    live = false
  }
}
