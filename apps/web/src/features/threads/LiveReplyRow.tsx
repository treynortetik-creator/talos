// The agent's reply as it is being written (#1720), in the footer of the thread's timeline above the working line. It has the bubble, width
// and font of a finished agent message and none of its buttons (no Copy, Share or Run while it is written). It is not a live region: the
// finished message is announced as always. A finished block is drawn once and kept (T3's per-block memo, markdownStreamBlocks.ts); only
// the newest block is worked out again as the text grows, and only what is new in it is put in (patchMarkup.ts; a list is one block,
// however long). No fade: the paragraph being written changes on every update, and a fade would start over each time. Mermaid and other
// heavy blocks are plain code here and become diagrams only in the finished message.

import { type MessageT, ownValue } from '@talos-app/protocol'
import { type MouseEvent, memo, useEffect, useLayoutEffect, useRef } from 'react'
import { renderMarkdown } from '../../lib/markdown.ts'
import { patchMarkup } from '../../lib/patchMarkup.ts'
import { useAnswererName } from '../thread-sessions/threadAgent.ts'
import { LIVE_REPLY_STALE_MS, useLiveReply } from './liveReply.ts'
import { tidyTail } from './liveTail.ts'
import { UnderRow } from './MessageView.tsx'
import { splitMarkdownBlocks } from './markdownStreamBlocks.ts'

const Block = memo(function Block({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!box.current) return
    patchMarkup(box.current, renderMarkdown(text))
    for (const link of box.current.querySelectorAll('a')) {
      link.tabIndex = -1
      link.setAttribute('aria-disabled', 'true')
    }
  }, [text])
  return <div ref={box} data-md-chunk="" style={{ display: 'contents' }} />
})

function LiveText({ text }: { text: string }) {
  const drawn = tidyTail(text)
  const blocks = splitMarkdownBlocks(drawn) ?? [drawn]
  // a link in text that is not finished is not opened: the finished message has them
  const noLinks = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('a')) e.preventDefault()
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only stops a link from opening
    // biome-ignore lint/a11y/useKeyWithClickEvents: only stops a link from opening
    <div className="live-reply prose-talos" data-testid="live-reply-text" onClick={noLinks}>
      {blocks.map((b, i) => (
        // blocks only change at the end, so the index keeps every finished block mounted
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <Block key={i} text={b} />
      ))}
    </div>
  )
}

export function LiveReplyRow({ threadId }: { threadId: string }) {
  const live = useLiveReply((s) => ownValue(s.byThread, threadId))
  const agent = useAnswererName(threadId)
  const at = live?.at
  // nothing for 20 s, counted from the last update: the writing stopped without a word, so the row goes (and one that is already
  // that old when the thread is opened is not drawn at all)
  useEffect(() => {
    if (at === undefined) return
    const t = setTimeout(
      () => useLiveReply.getState().drop(threadId),
      Math.max(0, at + LIVE_REPLY_STALE_MS - Date.now()),
    )
    return () => clearTimeout(t)
  }, [at, threadId])
  if (!live || Date.now() - live.at >= LIVE_REPLY_STALE_MS) return null
  const m: MessageT = {
    id: `live-${threadId}`,
    thread_id: threadId,
    author: 'agent',
    kind: 'text',
    text: live.text,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: new Date(live.at).toISOString(),
  }
  return (
    <article
      className="flex justify-start px-4 py-1 [overflow-anchor:none]"
      data-testid="live-reply"
      data-live-thread={threadId}
      aria-label={agent}
    >
      <div className="w-full min-w-0">
        <div className="w-full min-w-0 text-text">
          <LiveText text={live.text} />
          {/* the room of the finished message's own row: the text does not move when that takes over */}
          <div className="invisible" aria-hidden="true" inert>
            <UnderRow m={m} actionable />
          </div>
        </div>
      </div>
    </article>
  )
}
