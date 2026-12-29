// The fake Mac's sign-in to another agent, for Settings > Other agents.
import { AGENT_UNKNOWN_HERE } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { AgentSignInClient, AgentSignInStatus } from './v2Client.ts'

const CODE = { phase: 'code', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' }
const LINK = { phase: 'browser', url: 'https://cursor.com/api/auth/login' }
const PASTE = { phase: 'paste', url: 'https://accounts.google.com/o/oauth2/auth' }

export function createFakeAgentSignIn(d: { macOnline: () => boolean }): AgentSignInClient {
  const now: Record<string, AgentSignInStatus> = {
    chatgpt: { phase: 'out', fetchMb: 146 },
    grok: { phase: 'failed', message: AGENT_UNKNOWN_HERE },
  }
  const answer = async (agent: string, next?: AgentSignInStatus): Promise<AgentSignInStatus> => {
    if (!d.macOnline()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
    now[agent] = next ?? now[agent] ?? { phase: 'out' }
    return now[agent]
  }
  return {
    status: (a) => answer(a),
    start: (a, here) =>
      answer(a, a === 'gemini' ? PASTE : a === 'grok' && !here ? LINK : here ? { phase: 'browser' } : CODE),
    code: (a) => answer(a, { phase: 'in' }),
    cancel: (a) => answer(a, { phase: 'out' }),
    signOut: (a) => answer(a, { phase: 'out' }),
  }
}
