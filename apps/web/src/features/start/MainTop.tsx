// What the main thread carries at its top now that the app opens there: the lines about a card that is gone and a Mac that stays on an
// older version, the question about the phone and, once the owner has written something, the notification
// set-up card. Trouble notices are on every thread already (threads/Banners.tsx).
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { MacBehind } from '../health/MacBehind.tsx'
import { CardGoneNotice } from '../home/CardGoneNotice.tsx'
import { SetupCard } from '../home/SetupCard.tsx'
import { FirstStart } from './FirstStart.tsx'
import { PhoneCard } from './PhoneCard.tsx'

export function MainTop({ threadId }: { threadId: string }) {
  const main = useTalos((s) => s.config?.default_thread ?? 'general')
  return threadId === main ? (
    <>
      <FirstStart threadId={main} />
      <Top threadId={main} />
    </>
  ) : null
}

function Top({ threadId }: { threadId: string }) {
  const navigate = useNavigate()
  // a new person reads one thing first: the greeting (apps/bridge/src/onboarding-hello.ts)
  const wrote = useTalos((s) => Object.values(s.messages).some((all) => all?.some((m) => m.author === 'owner')))
  return (
    <div className="kb-hide-banner kb-hide-short-landscape">
      <CardGoneNotice />
      <MacBehind />
      <div className="flex flex-col gap-3 px-4 pt-2 empty:hidden">
        <PhoneCard threadId={threadId} />
        {wrote ? <SetupCard onSettings={() => navigate('/settings/notifications')} /> : null}
      </div>
    </div>
  )
}
