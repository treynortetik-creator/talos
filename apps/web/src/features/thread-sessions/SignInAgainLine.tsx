// A thread of another agent the owner is no longer signed in to: one line above the message box says that nobody answers here, with the way to
// the sign-in. The thread never goes to Claude instead.

import { buttonVariants } from '../../ui/button.tsx'
import { cn } from '../../ui/cn.ts'
import { Link } from '../../ui/link.tsx'
import { useWorkersStatus } from './store.ts'
import { useThreadAgent } from './threadAgent.ts'

/** The sign-in to another agent than Claude: where a thread whose sign-in ended leads. */
const otherAgentLink = (agent: string) => `/settings/agent-threads?section=other-agents#${agent}`

export function SignInAgainLine({ threadId }: { threadId: string }) {
  const agent = useThreadAgent(threadId)
  const status = useWorkersStatus()
  // only what the Mac itself says: an agent it has not listed yet is not one that is signed out
  if (!agent || agent.ready || !status?.agent_signin || !status.agents?.some((a) => a.id === agent.id)) return null
  return (
    <div data-testid="sign-in-again" className="flex items-center gap-x-3 border-t border-line px-3 py-1">
      <p className="m-0 min-w-0 flex-1 text-sm">You’re not signed in to {agent.name}, so nobody answers here.</p>
      <Link to={otherAgentLink(agent.id)} className={cn(buttonVariants({ variant: 'primary' }), 'shrink-0')}>
        Sign in
      </Link>
    </div>
  )
}
