// How long the launch screen stays over the app shell on a cold start: until the first screen's code has drawn and there is
// something true to show on it. The shell is mounted underneath the whole time, so nothing waits for the cover.
import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { type ClientState, useTalos } from '../../lib/client.ts'
import { firstScreenDrawn } from '../../ui/lazyPanel.tsx'
import { PASSING } from '../start/passing.ts'

/** The most the launch screen may cover the shell. Past it the owner gets the app's own words and its navigation. */
export const COVER_MAX_MS = 8000

/**
 * True while this start's first dial is still out and `pathname` has nothing true to draw yet: a thread would be blank, a
 * card would say "Loading…". Anything saved on the device ends it (it can be read while the dial goes on), and so does the
 * dial's end, good or bad.
 */
export function nothingToShow(s: ClientState, pathname: string): boolean {
  if (s.connection !== 'connecting' || s.readySeq !== undefined) return false
  if (pathname.startsWith('/card/')) {
    const id = pathname.slice('/card/'.length)
    return !s.cards.some((c) => c.id === id)
  }
  const showsChats = pathname === '/' || pathname === '/threads' || pathname.startsWith('/t/')
  return showsChats && s.threads.length === 0
}

/**
 * `covered`: draw the launch screen over the shell. `waiting`: the screen under it is drawn but has nothing to show.
 * An address that is only a stop on the way (`/open/<ref>`, "/" and the old start pages) has nothing of its own; `leadsOn` is
 * false when the shell draws something else there. `onDrawn` goes to <FirstScreenDrawn>. Once the cover has lifted it never comes back.
 */
export function useLaunchCover(
  pathname: string,
  leadsOn: boolean,
): { covered: boolean; waiting: boolean; onDrawn: () => void } {
  const [drawn, setDrawn] = useState(false)
  const [lifted, setLifted] = useState(false)
  const onTheWay = pathname.startsWith('/open/') || (leadsOn && PASSING.has(pathname))
  const waiting = useTalos((s) => nothingToShow(s, pathname)) || onTheWay
  const covered = !lifted && (!drawn || waiting)
  useEffect(() => {
    if (!covered) setLifted(true)
  }, [covered])
  useEffect(() => {
    const t = setTimeout(() => setLifted(true), COVER_MAX_MS)
    return () => clearTimeout(t)
  }, [])
  // A redirect can mount this marker before the destination's lazy import has even started.
  const onDrawn = useCallback(() => {
    if (onTheWay) return
    setDrawn(true)
    firstScreenDrawn()
  }, [onTheWay])
  return { covered, waiting: covered && waiting, onDrawn }
}

/** Sits beside the route inside the shell's Suspense boundary: its effect runs when the boundary has real content. */
export function FirstScreenDrawn({ onDrawn }: { onDrawn: () => void }) {
  useLayoutEffect(onDrawn, [onDrawn])
  return null
}
