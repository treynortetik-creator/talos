import { useEffect } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { playChatSound, unlockChatAudio } from '../../lib/platform.ts'

/** The sound of an agent reply that lands in the open thread while the app is in front. */
export function useReplySound(threadId: string): void {
  const client = useTalosClient()
  useEffect(() => {
    window.addEventListener('click', unlockChatAudio)
    window.addEventListener('keydown', unlockChatAudio)
    const off = client.onFrame('reply', (frame, meta) => {
      if (
        !document.hidden &&
        !meta?.catchup &&
        !frame.silent &&
        frame.message.author === 'agent' &&
        frame.message.thread_id === threadId
      )
        playChatSound('reply')
    })
    return () => {
      off()
      window.removeEventListener('click', unlockChatAudio)
      window.removeEventListener('keydown', unlockChatAudio)
    }
  }, [client, threadId])
}
