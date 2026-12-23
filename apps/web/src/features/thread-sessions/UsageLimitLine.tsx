// The thread's own session stopped at the usage limit: one full line above the message box says so and when it ends, and Details opens
// the header pill's sheet. The header has room for the pill alone on a phone and cuts the reason on a laptop. Words: words.ts `limit`.
// No live role: the header's live region already says the session's short words.
import { Button } from '../../ui/index.ts'
import { Sheet, SheetTrigger } from '../../ui/sheet.tsx'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { PHONE_QUERY } from '../phone/PhoneChrome.tsx'
import { useMediaQuery } from '../settings/useMedia.ts'
import { SessionSheet } from './SessionStatus.tsx'
import { useSessionWords } from './useSessionWords.ts'

export function UsageLimitLine({ threadId }: { threadId: string }) {
  const words = useSessionWords(threadId)
  const card = useAwaitingOwner(threadId).find((c) => c.kind === 'permission')
  const phone = useMediaQuery(PHONE_QUERY)
  if (!words?.limit) return null
  return (
    <div data-testid="usage-limit-line" className="flex items-center gap-x-3 border-t border-line px-3 py-1">
      <p className="m-0 min-w-0 flex-1 break-words text-sm text-text-2">{words.limit}</p>
      <Sheet>
        <SheetTrigger asChild>
          <Button variant="ghost" className="shrink-0 px-2 underline">
            Details
          </Button>
        </SheetTrigger>
        <SessionSheet
          words={words}
          cardHref={card ? `/card/${card.id}` : undefined}
          side={phone ? 'bottom' : 'right'}
        />
      </Sheet>
    </div>
  )
}
