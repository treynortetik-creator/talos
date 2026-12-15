// The add-a-tool frames' fixtures (mcp-added.ts), kept apart so gen-fixtures.ts and fixtures-reads.ts stay under the size budget.
import type { FixtureHelpers } from './fixtures-reads.ts'

type Frame = Record<string, unknown>

export function mcpAddedFixtures({ env, ulid, owner }: Pick<FixtureHelpers, 'env' | 'ulid' | 'owner'>): {
  unsigned: Record<string, Frame>
  signed: Record<string, Frame>
} {
  const signed: Record<string, Frame> = {}
  const unsigned: Record<string, Frame> = {}
  // the owner's own list of tools, one example web address on a reserved test domain
  signed['mcp_added.request'] = {
    ...env('mcp_added.request', 250),
    request_id: ulid(251),
    op: 'add',
    server: {
      name: 'example-notes',
      type: 'http',
      url: 'https://tools.example.test/mcp',
      headers: { Authorization: 'Bearer ${EXAMPLE_NOTES_TOKEN}' },
    },
    ...owner,
  }
  unsigned['mcp_added.result'] = {
    ...env('mcp_added.result', 252),
    request_id: ulid(251),
    ok: true,
    servers: [{ name: 'example-notes', type: 'http', target: 'https://tools.example.test', has_secrets: false }],
    // Claude's own setup: a name, a kind, a shown address and the names of values to type again; never an argument or a value
    candidates: [
      {
        name: 'example-linked',
        type: 'http',
        target: 'https://tools.example.test',
        values_to_enter: ['Authorization'],
        added: false,
      },
    ],
    left_out: 0,
  }
  return { unsigned, signed }
}
