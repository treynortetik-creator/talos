// The phone menu's bell, first of the four icons at the top: it shuts the menu and opens the panel.
import { BellWithCount } from './BellWithCount.tsx'
import { setBellOpen } from './store.ts'
import { waitingWords } from './useBell.ts'

export function BellMenuButton({ count, onOpen }: { count: number; onOpen: () => boolean }) {
  return (
    <button
      type="button"
      data-testid="menu-bell"
      aria-label={waitingWords(count)}
      title="Waiting for you"
      className="relative grid min-h-11 min-w-[min(2.75rem,44px)] place-items-center rounded-button text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome"
      onClick={() => {
        if (onOpen()) setBellOpen('phone')
      }}
    >
      <BellWithCount count={count} />
    </button>
  )
}
