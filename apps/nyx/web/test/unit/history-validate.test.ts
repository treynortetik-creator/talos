import { describe, expect, it } from 'vitest';
import { parseVersionList } from '#lib/server/validate-history.ts';
import { PAGES } from '../mock/fixtures.ts';
import { H, resetHistory, versionsAnswer } from '../mock/history.ts';

// The mock core answers in the shape the web app was given: its answers are what these parsers are read from, so a change of shape is one change here and in validate-history.ts.
const pages = () => structuredClone(PAGES) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const list = (id: string, q = '', shell = 'default') => versionsAnswer(id, new URLSearchParams(q), shell, pages()).body as any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('the list of versions', () => {
  it('is read whole: the current version, the total, each row newest first, what happened, who and what changed', () => {
    resetHistory();
    const l = parseVersionList(list(H.mine), { first: true });
    expect(l.currentVersion).toBe(6);
    expect(l.total).toBe(6);
    expect(l.items.map((r) => r.version)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(l.nextCursor).toBeNull();
    expect(l.items[0]).toMatchObject({ kind: 'edit', via: 'web', summary: 'Added a line about Hana', by: { name: 'Tamsin Okafor', me: true }, suggestedBy: null, approvedBy: null, selfApproved: false, broughtBackFrom: null, whatChanged: { fields: ['body'], addedLines: 1, removedLines: 0 } });
    // the fifth brought the second back, and says when the second was made
    expect(l.items[1]).toMatchObject({ kind: 'bring_back', broughtBackFrom: { version: 2, at: expect.stringMatching(/Z$/) } });
    // what the person's Claude did says so
    expect(l.items[2]).toMatchObject({ via: 'claude', summary: 'Added a quote from chat' });
  });
});

