// A Button that answers for the owner (allow, deny, send, pick a choice): it takes no press until it has been still on
// screen for ARM_MS (lib/pressArm.ts). It looks and focuses like any Button the whole time. A press it refuses also cancels
// the form submit it would have made, so Enter in a field waits the same way.
import { useLayoutEffect, useRef, useState } from 'react'
import { armedSince, type Placed, placeButton, pressRule } from '../lib/pressArm.ts'
import { Button, type ButtonProps } from './button.tsx'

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
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new meaning is a new button
  useLayoutEffect(() => {
    if (!ref.current) return
    const added = placeButton(ref.current)
    unit.current = added.unit
    return added.remove
  }, [means])
  return (
    <Button
      {...props}
      ref={ref}
      onPointerDown={press.down}
      onKeyDown={press.key}
      onClick={(e) => {
        if (press.accept(e)) onClick?.(e)
        else e.preventDefault()
      }}
    />
  )
}
