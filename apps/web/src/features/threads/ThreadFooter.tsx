// The footer of a thread's timeline (Timeline's footer slot), from top to bottom: the agent's reply as it is being written, then the
// working line. Nothing may rely on the live reply being the first row here: a row can be added above it.
import { LiveReplyRow } from './LiveReplyRow.tsx'
import { WorkingLine } from './WorkingLine.tsx'

export function ThreadFooter({ threadId }: { threadId: string }) {
  return (
    <>
      <LiveReplyRow threadId={threadId} />
      <WorkingLine key={threadId} threadId={threadId} />
    </>
  )
}
