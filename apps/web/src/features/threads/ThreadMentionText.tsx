// The owner's words with each `@Name` of a thread drawn as a link that opens it (protocol thread-mentions.ts).
import { linkableThreads, type ThreadT, threadMentions } from '@talos-app/protocol'
import { type ReactNode, useMemo } from 'react'
import { Link, useInRouterContext } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { inDrawnOrder } from './subThreads.ts'

/** The threads the owner may link from this one, in the order every list draws them. */
export function useLinkableThreads(threadId: string): ThreadT[] {
  const threads = useTalos((s) => s.threads)
  const config = useTalos((s) => s.config)
  return useMemo(
    () =>
      config ? inDrawnOrder(linkableThreads({ ...config, threads }, threadId).sort((a, b) => a.order - b.order)) : [],
    [threads, config, threadId],
  )
}

export function ThreadMentionText({ text, threadId }: { text: string; threadId: string }) {
  const threads = useLinkableThreads(threadId)
  const inRouter = useInRouterContext()
  const mentions = useMemo(() => threadMentions(text, threads), [text, threads])
  if (!inRouter || mentions.length === 0) return text
  const parts: ReactNode[] = []
  let from = 0
  for (const m of mentions) {
    parts.push(
      text.slice(from, m.start),
      <Link key={m.start} to={`/t/${encodeURIComponent(m.id)}`} className="font-medium text-accent-text underline">
        {text.slice(m.start, m.end)}
      </Link>,
    )
    from = m.end
  }
  return [...parts, text.slice(from)]
}
