// What the main thread carries at its top now that the app opens there: the line about a card that is gone, the one-time
// chat tip and the notification set-up card. Trouble notices are on every thread already (threads/Banners.tsx).
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { capacitorPlatform } from '../../lib/native.ts'
import { Button } from '../../ui/index.ts'
import { useFirstRun } from '../agent-config/firstRun.ts'
import { CardGoneNotice } from '../home/CardGoneNotice.tsx'
import { SetupCard } from '../home/SetupCard.tsx'

export function MainTop({ threadId }: { threadId: string }) {
  const main = useTalos((s) => s.config?.default_thread ?? 'general')
  return threadId === main ? <Top /> : null
}

function Top() {
  const navigate = useNavigate()
  const firstRunDue = useFirstRun((s) => s.stage !== null)
  return (
    <div className="kb-hide-banner kb-hide-short-landscape">
      <CardGoneNotice />
      <div className="flex flex-col gap-3 px-4 pt-2 empty:hidden">
        {firstRunDue ? null : <FirstChatTip />}
        <SetupCard onSettings={() => navigate('/settings/notifications')} />
      </div>
    </div>
  )
}

/** Shown once on each kind of app, and used up by being shown. */
function FirstChatTip() {
  const app = detectShell() === 'desktop' ? 'desktop' : capacitorPlatform()
  const key = `talos.firstChatTip.seen.${app}`
  const [visible, setVisible] = useState(() => {
    try {
      return localStorage.getItem(key) === null
    } catch {
      return false
    }
  })
  useEffect(() => {
    if (!visible) return
    try {
      localStorage.setItem(key, '1')
    } catch {
      // storage may be read-only: Got it still closes the tip
    }
  }, [key, visible])
  if (!visible) return null
  return (
    <aside aria-label="Chat tip" className="incised flex items-center gap-3 rounded-card bg-surface p-4">
      <p className="m-0 flex-1 text-sm">Type below to start a chat. Try asking “What can you help me with?”</p>
      <Button variant="ghost" onClick={() => setVisible(false)}>
        Got it
      </Button>
    </aside>
  )
}
