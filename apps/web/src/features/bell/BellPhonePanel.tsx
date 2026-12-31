// The phone's popup, under the header. It opens from the menu's row.
import { Sheet, SheetContent, SheetTitle } from '../../ui/index.ts'
import { BellList } from '../registry.ts'
import { setBellOpen, useBellStore } from './store.ts'

export function BellPhonePanel({ returnTo }: { returnTo: () => HTMLElement | null }) {
  const open = useBellStore((s) => s.open === 'phone')
  return (
    <Sheet open={open} onOpenChange={(o) => !o && setBellOpen(null)}>
      <SheetContent
        side="top"
        aria-describedby={undefined}
        data-testid="bell-panel"
        className="overflow-hidden p-0"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          returnTo()?.focus()
        }}
      >
        <SheetTitle className="sr-only">Notifications</SheetTitle>
        <BellList onClose={() => setBellOpen(null)} />
      </SheetContent>
    </Sheet>
  )
}
