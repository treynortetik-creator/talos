import { describe, expect, it } from 'vitest';
import { FLASH_NAME, flashImportCancelled, flashSaved, flashDeleted, flashRestored, flashSent, readFlash } from '#lib/flash.ts';

const A = '00000000-0000-4000-8000-000000000001';
describe('the one-time note a save or a delete leaves for the next page', () => {
  it('says what happened and, for a save, which page', () => {
    expect(readFlash(flashSaved(A))).toEqual({ kind: 'saved', id: A });
    expect(readFlash(flashDeleted(A))).toEqual({ kind: 'deleted', id: A });
    expect(readFlash(flashRestored(A))).toEqual({ kind: 'restored', id: A });
    expect(FLASH_NAME).toBe('nyx-flash');
  });
  it.each([undefined, '', 'saved', 'saved:', 'saved:not-an-id', 'restored', 'restored:', 'restored:x', 'restored:' + A + 'x', 'whatever', 'saved:' + A + 'x'])('anything else (%s) is nothing', (v) => {
    expect(readFlash(v)).toBeNull();
  });
  it('a deleted note whose page id is not one has no id, so no [Bring it back]', () => {
    for (const v of ['deleted', 'deleted:', 'deleted:x', 'deleted:not-an-id', 'deleted:' + A + 'x', 'deleted:../' + A, 'deleted:' + A + '\n']) expect(readFlash(v), JSON.stringify(v)).toEqual({ kind: 'deleted', id: null });
  });
  it('says a new page was sent, and to whom when it knows; a name that is too long is cut, one with control or direction characters is left out', () => {
    expect(readFlash(flashSent('Ana'))).toEqual({ kind: 'sent', who: 'Ana' });
    expect(readFlash(flashSent(null))).toEqual({ kind: 'sent', who: null });
    expect(readFlash(flashSent('Alex Example'))).toEqual({ kind: 'sent', who: 'Alex Example' });
    expect(readFlash(flashSent('x'.repeat(300)))).toEqual({ kind: 'sent', who: 'x'.repeat(100) });
    for (const v of ['sent:', 'sent:a\nb', 'sent:\u202eevil', 'sent:' + 'y'.repeat(101)]) expect(readFlash(v), JSON.stringify(v)).toEqual({ kind: 'sent', who: null });
  });
});

describe('the note after an import was cancelled', () => {
  it('is its own kind, and only the exact word', () => {
    expect(readFlash(flashImportCancelled())).toEqual({ kind: 'import_cancelled' });
    for (const v of ['import-cancelled:', 'import-cancelled\n', 'Import-cancelled', 'import_cancelled', 'cancelled']) expect(readFlash(v), JSON.stringify(v)).toBeNull();
  });
});
