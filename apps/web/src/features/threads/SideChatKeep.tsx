// A side chat that drops after a day without a message (subThreads.ts): its header says so quietly and offers Keep, which clears the
// mark in the owner's signed config.patch (`drops: null`). The Mac then treats it as any other side chat.
import type { ThreadT } from '@talos-app/protocol'
import { useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { useThreadPatch } from './manage/useThreadPatch.ts'

export function SideChatKeep({ thread, className }: { thread: ThreadT; className?: string }) {
  const { apply, macOnline } = useThreadPatch()
  const [failed, setFailed] = useState(false)
  const mac = useTalos((s) => s.presence.bridge_online)
  if (thread.drops !== true) return null
  const keep = async () => {
    const ok = await apply((all) => all, {}, { always: new Map([[thread.id, { drops: null }]]) })
    setFailed(!ok)
  }
  return (
    <button
      type="button"
      data-testid="side-chat-keep"
      disabled={!macOnline || !mac}
      title="It goes after a day without a message"
      onClick={() => void keep()}
      className={cn(
        'min-h-11 shrink-0 rounded-button px-3 text-sm',
        className ?? 'text-text-2 hover:bg-surface-2 hover:text-text',
      )}
    >
      {failed ? 'Try again' : 'Keep'}
    </button>
  )
}
