// A Button that answers for the owner (allow, deny, send, pick a choice): it takes no press until it has been still on
// screen for ARM_MS (lib/pressArm.ts). It looks and focuses like any Button the whole time. A press it refuses also cancels
// the form submit it would have made, so Enter in a field waits the same way. It says so in a line on the card (#1769):
// nothing was sent, and nothing is sent later.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { announce } from '../lib/announce.ts'
import { armedSince, type Placed, placeButton, pressRule } from '../lib/pressArm.ts'
import { Button, type ButtonProps } from './button.tsx'

const TOO_SOON = 'Too quick, so nothing was sent. Press again.'
const TOO_SOON_MS = 3000
// one line for all answer buttons: the next press of any of them takes it away, so it never stands beside an answer going out
let takeLine = () => {}

/** Where the line goes: on the heading of the card or sheet, where no button is, else just above the row of buttons. */
function lineAt(button: HTMLElement): { left: number; top: number } {
  const box = button.closest('[data-card-id], [role=dialog]')
  const r = (box ?? button.parentElement ?? button).getBoundingClientRect()
  // a card whose heading is scrolled away: over the app's own header
  return { left: r.left + r.width / 2, top: box ? r.top + 6 : r.top - 44 }
}

/** Drawn over the page and never in the card: a line that took room there would move the buttons and start their wait again. */
function TooSoon({ at }: { at: { left: number; top: number } }) {
  return createPortal(
    <p
      aria-hidden="true"
      data-testid="press-too-soon"
      className="pointer-events-none fixed m-0 w-max -translate-x-1/2 rounded-card border border-line bg-surface px-3 py-1.5 text-sm text-text shadow-lg"
      // above the full-screen approval sheet (PermissionCard), and never under the status bar or the Dynamic Island
      style={{
        left: at.left,
        top: `max(calc(env(safe-area-inset-top) + 8px), ${at.top}px)`,
        zIndex: 2147483001,
      }}
    >
      {TOO_SOON}
    </p>,
    document.body,
  )
}

/** `means`: what the button would answer, when that can change while the button stays; a change starts the wait again. */
export function AnswerButton({
  onClick,
  means,
  ...props
}: Omit<ButtonProps, 'ref' | 'asChild'> & { means?: string | undefined }) {
  const ref = useRef<HTMLButtonElement>(null)
  const unit = useRef<Placed | null>(null)
  const [press] = useState(() =>
    pressRule(
      (lag) => (unit.current ? armedSince(unit.current, lag) : null),
      () => ref.current,
    ),
  )
  const [refused, setRefused] = useState<{ left: number; top: number } | null>(null)
  useEffect(() => {
    if (!refused) return
    const t = setTimeout(() => setRefused(null), TOO_SOON_MS)
    return () => clearTimeout(t)
  }, [refused])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new meaning is a new button
  useLayoutEffect(() => {
    if (!ref.current) return
    const added = placeButton(ref.current)
    unit.current = added.unit
    return added.remove
  }, [means])
  return (
    <>
      <Button
        {...props}
        ref={ref}
        onPointerDown={press.down}
        onKeyDown={press.key}
        onClick={(e) => {
          takeLine()
          if (press.accept(e)) {
            onClick?.(e)
            return
          }
          e.preventDefault()
          setRefused(lineAt(e.currentTarget))
          takeLine = () => setRefused(null)
          announce(TOO_SOON)
        }}
      />
      {refused ? <TooSoon at={refused} /> : null}
    </>
  )
}
