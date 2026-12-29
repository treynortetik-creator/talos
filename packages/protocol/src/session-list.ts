// The Sessions view's list item and its kinds (docs/CLAUDE-CODE.md C4.6). session.ts re-exports all of it.
import { z } from 'zod'
import { IsoTs, ThreadId } from './ids.ts'

/** https://claude.ai/… only: an agent-supplied link must not become a phishing door. */
export function isClaudeAiUrl(u: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (typeof u !== 'string' || u.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(u)) return false
  try {
    const p = new URL(u)
    return (
      p.protocol === 'https:' && p.hostname === 'claude.ai' && p.port === '' && p.username === '' && p.password === ''
    )
  } catch {
    return false
  }
}

// `thread`: a thread's own worker session (docs/OPTION-C.md 9.4), parked ones included
export const SessionKind = z.enum(['subagent', 'interactive', 'background', 'cloud', 'headless', 'thread'])
export const SessionStatus = z.enum(['pending', 'working', 'blocked', 'done', 'failed', 'stopped', 'killed', 'unknown'])
export const SpawnKind = z.enum(['subagent', 'background', 'cloud'])

export const SessionListItem = z
  .strictObject({
    id: z.string().min(1).max(80),
    kind: SessionKind,
    title: z.string().max(120),
    status: SessionStatus,
    waiting_for: z.string().max(120).optional(),
    thread_id: ThreadId.optional(),
    url: z.string().refine(isClaudeAiUrl).optional(),
    /** "Show output" (`claude logs <id>`) exists for background sessions only. */
    output: z.enum(['available', 'not_available']),
    updated_at: IsoTs,
  })
  .refine((s) => s.output === 'not_available' || s.kind === 'background', {
    path: ['output'],
    message: 'only background sessions have output',
  })
