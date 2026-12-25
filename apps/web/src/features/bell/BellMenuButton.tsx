// The phone menu's bell, first of the four icons at the top: it shuts the menu and opens the panel.
import { BellWithCount } from './BellWithCount.tsx'
import { setBellOpen } from './store.ts'
import { bellWords } from './useBell.ts'

export function BellMenuButton({ count, fresh, onOpen }: { count: number; fresh: boolean; onOpen: () => boolean }) {
  return (
    <button
      type="button"
      data-testid="menu-bell"
      aria-label={bellWords(count, fresh)}
      title="Notifications"
      className="relative grid min-h-11 min-w-[min(2.75rem,44px)] place-items-center rounded-button text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome"
      onClick={() => {
        if (onOpen()) setBellOpen('phone')
      }}
    >
      <BellWithCount count={count} fresh={fresh} />
    </button>
  )
}
