// What the core says about an import is checked by hand, like every answer of the core. The shapes are the contract's (nyx main, the import routes and their tests).
import { describe, expect, it } from 'vitest';
import { parseImportItems } from '../../src/lib/server/validate-import.ts';

const ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';

describe('the items of an import', () => {
  it('never carries a page id or page text on to the browser', () => {
    const r = parseImportItems({ items: [{ path: 'a.md', title: 'A', action: 'changed', reason: null, section: null, page_id: ID, body: 'secret text' }], next_cursor: null });
    expect(JSON.stringify(r)).not.toContain(ID);
    expect(JSON.stringify(r)).not.toContain('secret text');
  });
});

