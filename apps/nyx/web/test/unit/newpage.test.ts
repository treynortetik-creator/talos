import { describe, expect, it } from 'vitest';
import { proposalBody, type NewValues } from '#lib/newpage.ts'
import { createProposal } from '#lib/server/proposalwrite.ts';
import { CoreError } from '#lib/server/core.ts';

const ok: NewValues = { title: 'Snow days', oneLine: 'What to say when a truck cannot get through.', body: 'Call back by noon.', sourceText: 'Depot meeting', sourceDate: '2026-12-07', section: '', sourceLink: '', reviewBy: '' };
const TEAM = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';

describe('what POST /api/proposals is sent for a new page (docs/API.md 11.9)', () => {
  it('a curator publishing: the team, the words, a reason and approve_now', () => {
    expect(proposalBody(ok, 'team', TEAM, 'publish')).toEqual({
      new_page: { place: 'team', team_id: TEAM },
      changes: { title: 'Snow days', one_line: 'What to say when a truck cannot get through.', body: 'Call back by noon.' },
      reason: 'What to say when a truck cannot get through.',
      source: { text: 'Depot meeting', date: '2026-12-07' },
      approve_now: true,
    });
  });
  it('asking another curator, and suggesting, are the same call without approve_now and without naming anyone', () => {
    for (const mode of ['ask', 'suggest'] as const) {
      const b = proposalBody(ok, 'team', TEAM, mode);
      expect(b).not.toHaveProperty('approve_now');
      expect(b).not.toHaveProperty('reviewer_id');
    }
  });
});

describe('what the core answers', () => {
  it.each([
    // [kind, sent (may it have reached the core?), what it is]
    ['signed_out', false, 'throws'], ['invalid', false, 'invalid'], ['not_allowed', false, 'refused'], ['not_found', false, 'gone'],
    ['bad_request', false, 'refused'], ['failed', false, 'refused'],
    ['conflict', true, 'refused'], ['conflict', false, 'refused'], ['failed', true, 'unsure'], ['unreachable', true, 'unsure'], ['unreachable', false, 'unreachable'],
  ] as const)('a %s (may have been sent: %s) is %s', async (kind, sent, want) => {
    const core = { send: async () => { throw new CoreError(kind, { error: { fields: [{ field: 'source.text', code: 'required' }] } }, sent); } };
    if (want === 'throws') await expect(createProposal(core, {}, null)).rejects.toMatchObject({ kind });
    else expect((await createProposal(core, {}, null)).kind).toBe(want);
  });
});
