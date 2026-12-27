// The fake Mac's sign-in to another agent, for Settings > Other agents: a state a test or a picture sets by hand, and what was asked.
import { AGENT_UNKNOWN_HERE } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { AgentSignInClient, AgentSignInStatus } from './v2Client.ts'

export type FakeAgentSignIn = AgentSignInClient & {
  calls: string[]
  set(next: AgentSignInStatus, agent?: string): void
}

const CODE = { phase: 'code', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' }
const LINK = { phase: 'browser', url: 'https://cursor.com/api/auth/login' }
const PASTE = { phase: 'paste', url: 'https://accounts.google.com/o/oauth2/auth' }

export function createFakeAgentSignIn(d: { macOnline: () => boolean }): FakeAgentSignIn {
  const now: Record<string, AgentSignInStatus> = {
    chatgpt: { phase: 'out', fetchMb: 146 },
    grok: { phase: 'failed', message: AGENT_UNKNOWN_HERE },
  }
  const calls: string[] = []
  const answer = async (agent: string, call: string, next?: AgentSignInStatus): Promise<AgentSignInStatus> => {
    calls.push(call)
    if (!d.macOnline()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
    now[agent] = next ?? now[agent] ?? { phase: 'out' }
    return now[agent]
  }
  return {
    calls,
    set: (next, agent = 'chatgpt') => {
      now[agent] = next
    },
    status: (a) => answer(a, 'status'),
    start: (a, here) =>
      answer(
        a,
        `start:${here}`,
        a === 'gemini' ? PASTE : a === 'grok' && !here ? LINK : here ? { phase: 'browser' } : CODE,
      ),
    code: (a, code) => answer(a, `code:${code}`, { phase: 'in' }),
    cancel: (a) => answer(a, 'cancel', { phase: 'out' }),
    signOut: (a) => answer(a, 'signout', { phase: 'out' }),
  }
}
