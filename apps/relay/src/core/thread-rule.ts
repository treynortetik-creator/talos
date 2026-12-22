import { type AgentConfigT, isNeedsYouPush, type PushIntent } from '@talos-app/protocol'

/** Why the thread's own setting holds this push back, or null when it may ring. A push with no (known) thread always may. */
export function threadHolds(
  intent: PushIntent,
  cfg: Pick<AgentConfigT, 'threads'>,
): 'thread_off' | 'thread_needs_you' | null {
  const thread = intent.thread_id ? cfg.threads.find((t) => t.id === intent.thread_id) : undefined
  if (thread?.notify === 'off') return 'thread_off'
  if (thread?.notify === 'needs_you' && !isNeedsYouPush(intent)) return 'thread_needs_you'
  return null
}
