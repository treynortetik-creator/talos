// "Put it on my Home Screen", under a list in the chat, and Apple's two steps. An app cannot place a widget itself: it can only say which
// list Apple's own screen shows first.
import { useState } from 'react'
import { chooseWidget } from '../../lib/nativeWidgets.ts'
import { Button } from '../../ui/index.ts'
import { Sheet, SheetContent, SheetTitle } from '../../ui/sheet.tsx'
import { useHomeScreen } from './homeScreen.ts'

export function HomeScreenButton({ widgetId }: { widgetId: string }) {
  const ready = useHomeScreen((s) => s.ready)
  const [open, setOpen] = useState(false)
  if (!ready) return null
  const steps = [
    <>
      Hold an empty spot on your Home Screen. Tap <b>Edit</b>, then <b>Add Widget</b>.
    </>,
    <>
      Search for <b>Talos</b> and tap <b>Add Widget</b>. Your list is already in it. If it shows another one, hold it,
      tap <b>Edit Widget</b> and choose yours.
    </>,
  ]
  return (
    <>
      <Button className="mt-2 w-full" onClick={() => void chooseWidget(widgetId).then(() => setOpen(true))}>
        Put it on my Home Screen
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent aria-describedby={undefined} className="flex flex-col gap-4">
          <SheetTitle className="m-0 text-base font-semibold">Two steps on your iPhone</SheetTitle>
          <ol className="m-0 flex list-none flex-col gap-4 p-0 text-sm">
            {steps.map((step, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two fixed steps
              <li key={i} className="flex gap-3">
                <span
                  aria-hidden="true"
                  className="grid size-6 shrink-0 place-items-center rounded-pill border border-line text-xs"
                >
                  {i + 1}
                </span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
          <Button className="w-full" onClick={() => setOpen(false)}>
            OK
          </Button>
        </SheetContent>
      </Sheet>
    </>
  )
}
