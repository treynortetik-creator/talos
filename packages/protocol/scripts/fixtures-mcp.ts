// The MCP sign-in frames (src/mcp-signin.ts): two signed requests and their answers, with a made-up server and a made-up address. Kept
// apart from fixtures-reads.ts so that function stays under the size budget. The helpers are gen-fixtures.ts's own, passed in.
import { mcpAddedFixtures } from './fixtures-mcp-added.ts'
import type { FixtureHelpers } from './fixtures-reads.ts'

type Frame = Record<string, unknown>

export function mcpSignInFixtures({ env, ulid, owner }: Pick<FixtureHelpers, 'env' | 'ulid' | 'owner'>): {
  unsigned: Record<string, Frame>
  signed: Record<string, Frame>
} {
  return {
    signed: {
      mcp_sign_in_start: { ...env('mcp_sign_in_start', 440), request_id: ulid(441), server: 'docs', ...owner },
      mcp_sign_in_complete: {
        ...env('mcp_sign_in_complete', 443),
        request_id: ulid(444),
        server: 'docs',
        pasted: 'http://localhost:3118/callback?code=c0de&state=s7ate',
        ...owner,
      },
    },
    unsigned: {
      mcp_sign_in_started: {
        ...env('mcp_sign_in_started', 442),
        request_id: ulid(441),
        server: 'docs',
        ok: true,
        url: 'https://auth.example.com/authorize?client_id=docs&state=s7ate',
      },
      mcp_sign_in_completed: {
        ...env('mcp_sign_in_completed', 445),
        request_id: ulid(444),
        server: 'docs',
        status: 'connected',
        ok: true,
      },
    },
  }
}

// The `session.mcp_servers` fixture: one connected server, one that needs a sign-in, and a connector of a Claude account.
export function mcpServersFixture(head: Record<string, unknown>, at: string): Record<string, unknown> {
  return {
    ...head,
    servers: [
      { name: 'notes', status: 'connected', scope: 'user', tools: 3 },
      { name: 'calendar', status: 'needs-auth', scope: 'user' },
      { name: 'claude.ai Docs', status: 'pending', scope: 'claudeai' },
    ],
    at,
  }
}

/** The sign-in frames and the add-a-tool frames (fixtures-mcp-added.ts), as one part for gen-fixtures.ts. */
export function mcpFixtures(h: Pick<FixtureHelpers, 'env' | 'ulid' | 'owner'>) {
  const a = mcpSignInFixtures(h)
  const b = mcpAddedFixtures(h)
  return { unsigned: { ...a.unsigned, ...b.unsigned }, signed: { ...a.signed, ...b.signed } }
}
