// What + opens: an empty thread called "New thread", the cursor in the message box (newThread.ts makes it on the first message).
import { NEW_THREAD_NAME } from '@talos-app/protocol'
import { useLocation } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { useMacName } from '../../lib/macInfo.ts'
import { cn } from '../../ui/cn.ts'
import { IconThreads } from '../../ui/icons.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { Composer } from '../composer/Composer.tsx'
import { DropZone } from '../composer/DropZone.tsx'
import { PHONE_QUERY } from '../phone/PhoneChrome.tsx'
import { MacNameButton, phoneHeaderHeight } from '../phone/PhoneHeader.tsx'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { useMediaQuery } from '../settings/useMedia.ts'
import { Banners } from './Banners.tsx'
import { EmptyThread } from './EmptyThread.tsx'
import { NEW_THREAD_BOX, useThreadStarter } from './newThread.ts'
import { useAgentName } from './useThreads.ts'

/** Keyed by the visit: + on this screen puts the cursor back in the box. */
export function NewThreadScreen() {
  return <EmptyNewThread key={useLocation().key} />
}

function EmptyNewThread() {
  const agent = useAgentName()
  const macName = useMacName() // iPhone app with two or more Macs: the first message goes to this one
  const phone = useMediaQuery(PHONE_QUERY)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const setPanel = usePhonePanel((s) => s.set)
  const { starter, note } = useThreadStarter()
  return (
    <DropZone
      threadId={NEW_THREAD_BOX}
      className="relative flex h-full min-h-0 flex-col"
      data-testid="new-thread-screen"
    >
      {phone ? (
        <header
          className={cn(
            'kb-hide-short frieze flex shrink-0 items-center px-0.5 pt-[env(safe-area-inset-top)]',
            phoneHeaderHeight(macName),
          )}
        >
          <button
            type="button"
            aria-label="Open menu"
            aria-haspopup="dialog"
            data-phone-opener="menu"
            onClick={() => setPanel('menu')}
            className="grid size-[44px] shrink-0 place-items-center rounded-pill hover:bg-chrome-hover"
          >
            <IconThreads />
          </button>
          <div className="flex min-w-0 flex-col pl-0.5">
            <h1 className="m-0 truncate font-display text-base font-semibold leading-tight">{NEW_THREAD_NAME}</h1>
            <MacNameButton name={macName} />
          </div>
        </header>
      ) : (
        <header className="kb-hide-short flex items-center gap-3 py-2.5 pt-[calc(0.625rem+env(safe-area-inset-top))] pl-4">
          <ThreadIcon id="new_thread" size={40} />
          <h1 className="m-0 truncate font-display text-xl font-semibold leading-tight">{NEW_THREAD_NAME}</h1>
        </header>
      )}
      <Banners />
      <ScrollRegion label={NEW_THREAD_NAME} className="min-h-0 flex-1 overflow-y-auto">
        <EmptyThread agent={agent} macOnline={macOnline} note={note} />
      </ScrollRegion>
      <Composer threadId={NEW_THREAD_BOX} placeholder={`Message ${macName ?? agent}`} starter={starter} />
    </DropZone>
  )
}
