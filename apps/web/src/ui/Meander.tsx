// The Greek-key rule (spec 8.10): at most once per screen, under the main header. Inked by --meander-ink.

import { cn } from './cn.ts'
import { GreekIcon } from './GreekIcon.tsx'

export function Meander({ className }: { className?: string }) {
  return <div aria-hidden="true" data-meander="" className={cn('meander-rule', className)} />
}

export function PotteryFrieze() {
  return (
    <div
      aria-hidden="true"
      className="flex w-fit items-center gap-3 border-y-2 border-current px-4 py-1 text-accent-text"
    >
      {['artemis', 'discus', 'apollo'].map((name) => (
        <GreekIcon key={name} name={name} size={32} tile="terracotta" />
      ))}
    </div>
  )
}
