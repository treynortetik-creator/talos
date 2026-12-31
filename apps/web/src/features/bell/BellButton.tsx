// The computer's way in: the bell at the top of the sidebar, folded or not.
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/index.ts'
import { BellList } from '../registry.ts'
import { BellWithCount } from './BellWithCount.tsx'
import { setBellOpen, useBellStore } from './store.ts'
import { bellWords } from './useBell.ts'

export function BellButton({ count, fresh }: { count: number; fresh: boolean }) {
  const open = useBellStore((s) => s.open === 'side')
  return (
    <Popover open={open} onOpenChange={(o) => setBellOpen(o ? 'side' : null)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="bell-button"
          aria-label={bellWords(count, fresh)}
          title="Notifications"
          className="relative grid min-h-11 min-w-[min(2.75rem,44px)] place-items-center rounded-button text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome"
        >
          <BellWithCount count={count} fresh={fresh} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Notifications"
        className="max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-[min(22rem,calc(100vw-1rem))] overflow-hidden p-0"
      >
        <BellList onClose={() => setBellOpen(null)} />
      </PopoverContent>
    </Popover>
  )
}
