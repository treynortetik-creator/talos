import { useEffect, useState } from 'react'

/** The phone layout: below the sidebar's 768 px (Tailwind md). */
export const PHONE_QUERY = '(max-width: 767px)'

export function useMediaQuery(query: string): boolean {
  const [match, setMatch] = useState(() =>
    typeof window === 'undefined' || typeof window.matchMedia !== 'function' ? false : window.matchMedia(query).matches,
  )
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return // jsdom and very old browsers: treat as no match
    const mq = window.matchMedia(query)
    const on = () => setMatch(mq.matches)
    on()
    // A bare stand-in for matchMedia (tests, odd webviews) may have no listener methods: read it once and leave it
    if (typeof mq.addEventListener !== 'function') return
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return match
}
