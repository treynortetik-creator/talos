// The Memory view's read of Nyx (frames-nyx-read.ts) and the sign-in to another agent (frames-agent-signin.ts): one signed ask, one answer
// each, with a made-up page, address, code and names. Kept apart
// from fixtures-reads.ts so that function stays under the size budget. The helpers are gen-fixtures.ts's own, passed in.
import type { FixtureHelpers } from './fixtures-reads.ts'

type Frame = Record<string, unknown>

export function nyxReadFixtures({ env, ulid, owner }: Pick<FixtureHelpers, 'env' | 'ulid' | 'owner'>): {
  unsigned: Record<string, Frame>
  signed: Record<string, Frame>
} {
  return {
    signed: {
      'nyx.read': { ...env('nyx.read', 430), request_id: ulid(431), op: 'search', q: 'juniper', ...owner },
      'agent.signin': { ...env('agent.signin', 433), request_id: ulid(434), agent: 'chatgpt', op: 'start', ...owner },
    },
    unsigned: {
      'agent.signin_result': {
        ...env('agent.signin_result', 435),
        request_id: ulid(434),
        agent: 'chatgpt',
        phase: 'code',
        url: 'https://auth.openai.com/codex/device',
        code: 'ABCD-1234',
      },
      'nyx.read_result': {
        ...env('nyx.read_result', 432),
        request_id: ulid(431),
        state: 'ok',
        items: [
          {
            id: '5d2c9f1e-7a33-4b0e-9a55-0d6a2b1c3e4f',
            title: 'Juniper team',
            scope: 'team',
            team_name: 'Atlas',
            citation: 'https://nyx.example.com/page/5d2c9f1e-7a33-4b0e-9a55-0d6a2b1c3e4f',
            snippet: 'Minutes from the planning call.',
          },
        ],
      },
    },
  }
}
