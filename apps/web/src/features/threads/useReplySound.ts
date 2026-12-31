import { useEffect, useRef } from 'react'
import { announce, cancelAnnouncement } from '../../lib/announce.ts'
import { useTalosClient } from '../../lib/client.ts'
import { playChatSound, unlockChatAudio } from '../../lib/platform.ts'
import { isCovered } from '../look/idle/cover.ts'
import { lastLine } from './lastLine.ts'
import { replyArrivals } from './replyArrivals.ts'

/** What arrives in the chat on screen (replyArrivals.ts): a sound for a reply as it comes, and once in words for a screen reader. */
export function useReplySound(threadId: string, agent: string, covered: boolean): void {
  const client = useTalosClient()
  // read as a message arrives: a name that loads late must not take back what is about to be spoken
  const now = useRef({ agent, covered })
  now.current = { agent, covered }
  useEffect(() => {
    window.addEventListener('click', unlockChatAudio)
    window.addEventListener('keydown', unlockChatAudio)
    const sources: string[] = []
    const off = replyArrivals(client).listen(threadId, ({ message: m, from, missed }) => {
      if (m.author === 'agent' && !missed) playChatSound('reply')
      if (now.current.covered || isCovered(threadId)) return
      const source = `reply:${threadId}:${m.id}`
      sources.push(source)
      announce(`${from ?? now.current.agent}: ${m.text?.slice(0, 200) || lastLine(m) || 'New message'}`, source)
    })
    return () => {
      off()
      for (const source of sources) cancelAnnouncement(source)
      window.removeEventListener('click', unlockChatAudio)
      window.removeEventListener('keydown', unlockChatAudio)
    }
  }, [client, threadId])
}
