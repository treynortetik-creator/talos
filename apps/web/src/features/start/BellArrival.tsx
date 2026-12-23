// Opens the bell that a way in asked for, once the page is where it was going. Drawn after the phone's chrome, so the
// close it does on a change of address has already happened.
import { useEffect } from 'react'
import { useLocation } from 'react-router'
import { openBell, useArrival } from './arrival.ts'
import { PASSING } from './passing.ts'

export function BellArrival() {
  const { pathname } = useLocation()
  const asked = useArrival((s) => s.bell)
  useEffect(() => {
    if (!asked || PASSING.has(pathname)) return
    useArrival.setState({ bell: false })
    openBell()
  }, [asked, pathname])
  return null
}
