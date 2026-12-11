// The pure parts of the import screens: what is checked on the device, what the counts say, how a secret is told, and what each error says.
import { describe, expect, it } from 'vitest';
import {
  IMPORT_MAX_BYTES, IMPORT_MAX_FILES, announceStep, checkPicked, errorCodeFor, heldItem, isImportId, notBroughtRows, placeValue, readShow, readyCount, tabsOf, untilWords,
} from '#lib/import.ts';
import { W } from '#lib/words.ts';

const counts = (o: Partial<Record<'files' | 'new' | 'changed' | 'same' | 'duplicate' | 'skipped' | 'refused', number>> = {}) => ({ files: 0, new: 0, changed: 0, same: 0, duplicate: 0, skipped: 0, refused: 0, ...o });

describe('what is refused on the device, with no request', () => {
  it('nothing picked', () => {
    expect(checkPicked([])).toBe('nothing');
  });
  it('more than 200 MB in all', () => {
    expect(checkPicked([{ size: IMPORT_MAX_BYTES }])).toBeNull();
    expect(checkPicked([{ size: IMPORT_MAX_BYTES + 1 }])).toBe('picked_too_large');
    expect(checkPicked([{ size: IMPORT_MAX_BYTES / 2 }, { size: IMPORT_MAX_BYTES / 2 + 1 }])).toBe('picked_too_large');
  });
  it('more than 5,000 files', () => {
    expect(checkPicked(Array.from({ length: IMPORT_MAX_FILES }, () => ({ size: 1 })))).toBeNull();
    expect(checkPicked(Array.from({ length: IMPORT_MAX_FILES + 1 }, () => ({ size: 1 })))).toBe('too_many_files');
  });
  it('too big wins over too many (it is the one the person can fix first)', () => {
    expect(checkPicked(Array.from({ length: IMPORT_MAX_FILES + 1 }, () => ({ size: IMPORT_MAX_BYTES })))).toBe('picked_too_large');
  });
});

describe('the place part of an upload', () => {
  it('mine, company, or team:<id>', () => {
    expect(placeValue({ kind: 'mine', id: null })).toBe('mine');
    expect(placeValue({ kind: 'company', id: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01' })).toBe('company');
    expect(placeValue({ kind: 'team', id: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01' })).toBe('team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01');
  });
});

describe('an import id', () => {
  it('is a uuid, and nothing else reaches the core', () => {
    expect(isImportId('7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01')).toBe(true);
    for (const bad of ['', 'x', '../etc', '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f0', '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01/commit']) expect(isImportId(bad), bad).toBe(false);
  });
});

describe('a 413 says its real cause, never a size nobody measured', () => {
  it('an edge or proxy 413 on a small upload (no core code) is the server refusing that size, with no 200 MB in it', () => {
    // the owner's first real import: a 6 MB zip, an edge still capping at 1 MB, a 413 with a plain body
    const code = errorCodeFor(413, null);
    expect(code).toBe('refused_size');
    expect(W.import.upload.errors[code]).toBe('The server refused a file this size. Try again, or contact your admin.');
    expect(W.import.upload.errors[code]).not.toMatch(/200/);
  });
  it("the core's own too_large names no number either (it is also said for a zip too big once unpacked)", () => {
    expect(W.import.upload.errors[errorCodeFor(413, 'too_large')]).not.toMatch(/\d+ ?MB/);
  });
  it('only what the device itself measured says 200 MB', () => {
    expect(checkPicked([{ size: IMPORT_MAX_BYTES + 1 }])).toBe('picked_too_large');
    expect(W.import.upload.errors.picked_too_large).toMatch(/200 MB/);
  });
});

describe('each answer of the core has its own line', () => {
  it('by status and code', () => {
    const cases: [number, string | null, string][] = [
      [413, 'too_large', 'too_large'], [413, 'too_many_files', 'too_many_files'], [413, 'body_too_large', 'refused_size'], [413, null, 'refused_size'], [413, 'Payload Too Large', 'refused_size'],
      [422, 'zip_bomb', 'zip_bomb'], [422, 'bad_zip', 'bad_zip'], [422, 'unreadable_upload', 'unreadable_upload'],
      [408, 'upload_stalled', 'upload_stalled'], [408, 'upload_too_slow', 'upload_too_slow'], [408, 'upload_closed', 'upload_stalled'],
      [429, 'too_many_imports', 'too_many_imports'], [429, 'too_much_staged', 'too_much_staged'], [503, 'busy', 'busy'], [503, 'unavailable', 'busy'],
      [403, 'not_yours', 'not_yours'], [415, 'unsupported_media_type', 'unsupported'], [415, null, 'unsupported'],
      [500, 'server_error', 'other'], [400, 'bad_request', 'other'], [422, 'validation_failed', 'other'], [0, null, 'network'], [504, 'check_timeout', 'check_timeout'],
    ];
    for (const [status, code, want] of cases) expect(errorCodeFor(status, code), `${status} ${code}`).toBe(want);
  });
  it('says every one in words, with no code and no dash', () => {
    for (const [code, line] of Object.entries(W.import.upload.errors)) {
      expect(line, code).toMatch(/\S/);
      expect(line, code).not.toMatch(/—|_/);
    }
    expect(W.import.upload.errors.too_many_imports).toBe('You have 5 imports open: finish or cancel one first.');
    expect(W.import.upload.errors.too_much_staged).toBe("Another upload of yours is still going. Try again when it's done.");
    expect(W.import.upload.errors.busy).toBe('Nyx is busy with other uploads. Try again in a minute.');
  });
});

describe('the headline and what is not brought in', () => {
  it('what comes in is new and changed, never the ones already the same', () => {
    expect(readyCount(counts({ new: 120, changed: 15, same: 7 }))).toBe(135);
    expect(W.import.check.ready(135, { new: 120, changed: 15, same: 7 })).toBe('135 notes to bring in: 120 new, 15 changed. 7 are already in Nyx as they are.');
    expect(W.import.check.bringIn(135)).toBe('Bring in 135 notes');
  });
  it('leaves out what is zero, and says one note in the singular', () => {
    expect(W.import.check.ready(1, { new: 1, changed: 0, same: 0 })).toBe('1 note to bring in: 1 new.');
    expect(W.import.check.ready(2, { new: 0, changed: 2, same: 1 })).toBe('2 notes to bring in: 2 changed. 1 is already in Nyx as it is.');
    expect(W.import.check.bringIn(1)).toBe('Bring in 1 note');
  });
  it('nothing new or changed: no Bring in, and it says what is true', () => {
    expect(W.import.check.allThere).toBe('Every note that can come in is already in Nyx.');
    expect(W.import.check.nothingToBring).toBe('Nothing here can come in. You can cancel, and import something else.');
    expect(W.import.check.heldHint).toBe('Nothing else is ready. The held-back files below can be brought back for checking.');
  });
  it('the not-brought-in rows are the skipped reasons, in the plain words of the plan', () => {
    const rows = notBroughtRows([
      { reason: 'hidden', count: 3 }, { reason: 'too_big', count: 2 }, { reason: 'not_a_note', count: 1 }, { reason: 'same_title', count: 2 }, { reason: 'secret', count: 4 }, { reason: 'secret_blanked', count: 1 }, { reason: 'same_path', count: 1 }, { reason: 'something_new', count: 5 },
    ]);
    expect(rows.map((r) => r.text)).toEqual(['3 hidden files (like .obsidian)', '2 too big (over 1 MB, or a note over 512 KB)', '1 not a note', '1 with the same path as another file', '5 not brought in']);
  });
  it('a title shared by notes is a note, not a problem: they all come in', () => {
    expect(W.import.check.sameTitle(2)).toBe('2 notes have the same title as another note: they all come in.');
    expect(W.import.check.sameTitle(1)).toBe('1 note has the same title as another note: they all come in.');
    expect(W.import.check.willGo('Mine')).toBe('They will go to Mine.');
  });
  it('links: found, not found, and the ones that match more than one page', () => {
    expect(W.import.check.linksLine({ total: 310, resolved: 298, unresolved: 9, ambiguous: 3 })).toBe("310 links between notes: 298 work, 9 point to notes that aren't here, 3 could mean more than one note.");
    expect(W.import.check.linksLine({ total: 6, resolved: 4, unresolved: 1, ambiguous: 1 })).toBe("6 links between notes: 4 work, 1 points to a note that isn't here, 1 could mean more than one note.");
    expect(W.import.check.linksLine({ total: 5, resolved: 4, unresolved: 1, ambiguous: 0 })).toBe("5 links between notes: 4 work, 1 points to a note that isn't here.");
    expect(W.import.check.linksLine({ total: 1, resolved: 1, unresolved: 0, ambiguous: 0 })).toBe('1 link between notes: 1 works.');
    expect(W.import.check.linksLine({ total: 3, resolved: 0, unresolved: 2, ambiguous: 1 })).toBe("3 links between notes: 2 point to notes that aren't here, 1 could mean more than one note.");
    expect(W.import.check.linksLine({ total: 0, resolved: 0, unresolved: 0, ambiguous: 0 })).toBe('No links between these notes.');
  });
  it('a section line', () => {
    expect(W.import.check.section('Projects / Atlas', 12)).toBe('Projects / Atlas: 12 notes');
    expect(W.import.check.section('Glaze', 1)).toBe('Glaze: 1 note');
  });
});

describe('which notes are listed', () => {
  it('a tab for each kind that has notes, and the first one is shown', () => {
    const t = tabsOf(counts({ new: 120, changed: 15, same: 7, skipped: 6, refused: 4, duplicate: 1 }));
    expect(t.map((x) => [x.key, x.n])).toEqual([['new', 120], ['changed', 15], ['same', 7], ['skipped', 6], ['refused', 4], ['duplicate', 1]]);
    expect(tabsOf(counts({ changed: 2, skipped: 1 })).map((x) => x.key)).toEqual(['changed', 'skipped']);
    expect(tabsOf(counts())).toEqual([]);
  });
  it('the address says which one, and a word that is not a kind is the first', () => {
    expect(readShow('same', counts({ new: 1, same: 2 }))).toBe('same');
    expect(readShow('nonsense', counts({ new: 1, same: 2 }))).toBe('new');
    expect(readShow(null, counts({ changed: 2 }))).toBe('changed');
    expect(readShow('new', counts({ changed: 2 }))).toBe('changed'); // a tab with nothing in it is not one
    expect(readShow(null, counts())).toBeNull();
  });
});

describe('a held-back file (it looks like a password or key)', () => {
  it('says the line and the kind in words, and can come in with the secret blanked', () => {
    const h = heldItem({ path: 'Wifi.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: 4, kind: 'API key' }, { line: 9, kind: 'password line' }] });
    expect(h).toEqual({ releasable: true, blanks: true, note: null, spots: ['Line 4: looks like an API key', 'Line 9: looks like a password'] });
  });
  it('every kind of the core has its words; one it does not know says the general thing', () => {
    expect(W.import.held.spot(3, 'private key block')).toBe('Line 3: looks like a private key');
    expect(W.import.held.spot(3, 'password in a web address')).toBe('Line 3: looks like a password in a web address');
    expect(W.import.held.spot(3, 'long random string')).toBe('Line 3: looks like a long random key');
    expect(W.import.held.spot(3, 'card number with its code')).toBe('Line 3: looks like a card number with its code');
    expect(W.import.held.spot(3, 'a kind from the future')).toBe('Line 3: looks like a password or key');
    expect(W.import.held.spot(null, 'file name that says it holds secrets')).toBe('The file name says it holds a password or key');
  });
  it('the core\'s "couldn\'t be read to blank" kind (no blanked copy) cannot be released either: no box, the same line', () => {
    const h = heldItem({ path: 'x.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: null, kind: "couldn't be read to blank" }] });
    expect(h).toEqual({ releasable: false, blanks: true, note: "Nyx couldn't read this file to take the secrets out. Fix it and import again.", spots: [] });
  });
  it('a file with no secret named has no copy to release (the core could not read it): no box, and a line that says what to do', () => {
    expect(heldItem({ path: 'a.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [] })).toEqual({ releasable: false, blanks: true, note: "Nyx couldn't read this file to take the secrets out. Fix it and import again.", spots: [] });
  });
  it('a file only its name looked secret for can come in, and nothing is blanked in it: the label does not say so', () => {
    const h = heldItem({ path: 'Passwords.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: null, kind: 'file name that says it holds secrets' }] });
    expect(h).toMatchObject({ releasable: true, blanks: false });
    expect(W.import.held.pick('Passwords.md', false)).toBe('Bring back Passwords.md for checking');
    expect(W.import.held.pick('Wifi.md', true)).toBe('Bring back Wifi.md for checking, with its secrets blanked');
  });
  it('released and cancelled words', () => {
    expect(W.import.held.released(2)).toBe('Brought back for checking: 2 files.');
    expect(W.import.held.released(1)).toBe('Brought back for checking: 1 file.');
    expect(W.import.held.more(3)).toBe('3 more held-back files are not listed here.');
    expect(W.import.waiting.cancelled).toBe('Import cancelled.');
    expect(W.import.ended.cancelled).toBe('This import was cancelled.');
    expect(W.import.upload.errors.too_many_imports).toBe('You have 5 imports open: finish or cancel one first.');
    expect(W.import.undo.undoneOn('Nov 27, 2026')).toBe('This import was undone on Nov 27, 2026: its new pages were put away and its changed pages put back as they were.');
  });
  it('the file name itself looks secret: no box, rename it', () => {
    const h = heldItem({ path: 'k.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: null, kind: 'secret in the file name' }] });
    expect(h).toMatchObject({ releasable: false, note: 'The file name itself looks secret. Rename it and import again.' });
  });
  it('still secret after blanking: stays held back, fix it', () => {
    const h = heldItem({ path: 'k.md', title: null, action: 'refused', reason: 'secret', section: null, secret: [{ line: null, kind: 'still looks secret after blanking' }] });
    expect(h).toMatchObject({ releasable: false, note: 'Still looks secret after blanking. Fix it and import again.' });
  });
  it('consecutive lines of one kind are one row; a gap or another kind starts a new one', () => {
    const at = (line: number | null, kind: string) => ({ line, kind });
    const lines = (from: number, to: number, kind = 'password line') => Array.from({ length: to - from + 1 }, (_, i) => at(from + i, kind));
    const h = (secret: { line: number | null; kind: string }[]) => heldItem({ path: 'Keys.md', title: null, action: 'refused', reason: 'secret', section: null, secret }).spots;
    expect(h(lines(12, 201))).toEqual(['Lines 12–201: look like passwords (190 lines)']);
    expect(h(lines(12, 13))).toEqual(['Lines 12–13: look like passwords (2 lines)']);
    expect(h([at(12, 'password line')])).toEqual(['Line 12: looks like a password']);
    expect(h([...lines(3, 5), at(9, 'password line'), ...lines(10, 11, 'API key'), at(40, 'API key')])).toEqual([
      'Lines 3–5: look like passwords (3 lines)', 'Line 9: looks like a password', 'Lines 10–11: look like API keys (2 lines)', 'Line 40: looks like an API key',
    ]);
    // the same lines in another order or with a repeat are not made into a range
    expect(h([at(5, 'password line'), at(4, 'password line')])).toEqual(['Line 5: looks like a password', 'Line 4: looks like a password']);
    expect(h([at(null, 'file name that says it holds secrets')])).toEqual(['The file name says it holds a password or key']);
    expect(h(lines(1, 2, 'a kind from the future'))).toEqual(['Lines 1–2: look like passwords or keys (2 lines)']);
    expect(W.import.held.spotRange(1, 2, 'private key block')).toBe('Lines 1–2: look like private keys (2 lines)');
    expect(W.import.held.spotRange(1, 2, 'password in a web address')).toBe('Lines 1–2: look like passwords in web addresses (2 lines)');
    expect(W.import.held.spotRange(1, 2, 'long random string')).toBe('Lines 1–2: look like long random keys (2 lines)');
    expect(W.import.held.spotRange(1, 2, 'card number with its code')).toBe('Lines 1–2: look like card numbers with their codes (2 lines)');
  });
  it('never says a value, however the core names the kind', () => {
    expect(W.import.held.spot(2, 'hunter22xyz9')).not.toContain('hunter22xyz9');
  });
});

describe('how far the upload has got, for a screen reader', () => {
  it('speaks at 25% steps, once each, never for every byte', () => {
    const total = 1000;
    const said: number[] = [];
    let last = 0;
    for (let loaded = 0; loaded <= total; loaded += 7) {
      const s = announceStep(loaded, total, last);
      if (s !== null) {
        said.push(s);
        last = s;
      }
    }
    expect(announceStep(total, total, last)).toBe(last === 100 ? null : 100);
    expect(said).toEqual([25, 50, 75]);
  });
  it('a jump past several steps says the newest', () => {
    expect(announceStep(900, 1000, 0)).toBe(75);
    expect(announceStep(1000, 1000, 0)).toBe(100);
    expect(announceStep(10, 1000, 0)).toBeNull();
    expect(announceStep(5, 0, 0)).toBeNull();
  });
  it('the line is "Sending... 42 of 180 MB", and small sends show a tenth', () => {
    const MB = 1024 * 1024;
    expect(W.import.upload.sending(42 * MB, 180 * MB)).toBe('Sending… 42 of 180 MB');
    expect(W.import.upload.sending(0.4 * MB, 2.1 * MB)).toBe('Sending… 0.4 of 2.1 MB');
    expect(W.import.upload.checking).toBe('Checking your notes…');
  });
});

describe('how long a check is kept', () => {
  const zone = 'UTC';
  it('today, tomorrow, or the day', () => {
    expect(untilWords('2026-11-28T15:40:00Z', zone, '2026-11-27T10:00:00Z')).toBe('3:40 PM tomorrow');
    expect(untilWords('2026-11-27T15:40:00Z', zone, '2026-11-27T10:00:00Z')).toBe('3:40 PM today');
    expect(untilWords('2026-12-02T15:40:00Z', zone, '2026-11-27T10:00:00Z')).toBe('Dec 2, 3:40 PM');
  });
  it('is read in the person\'s own zone', () => {
    expect(untilWords('2026-11-28T14:40:00Z', 'Asia/Tokyo', '2026-11-27T10:00:00Z')).toBe('11:40 PM tomorrow');
  });
});

describe('the words that are said once', () => {
  it('sections and the recent imports', () => {
    expect(W.import.check.sectionsNote('Mine')).toBe('Each folder becomes a section in Mine.');
    expect(W.import.check.sectionsNote('Atlas')).toBe('Each folder becomes a section in Atlas.'); // a team import names its team, never Mine
    expect(W.import.recent.title).toBe('Recent imports');
    expect(W.import.recent.row('Mine', 'Dec 2, 3:40 PM')).toBe('Import to Mine, Dec 2, 3:40 PM');
    expect(W.import.recent.undoName('Mine', 'Dec 2, 3:40 PM')).toBe('Undo the import to Mine from Dec 2, 3:40 PM');
  });
  it('undo', () => {
    expect(W.import.undo.ask(120, 15)).toBe('Undo puts away the 120 new pages and puts back the 15 changed pages as they were. Pages edited since stay. Importing the same folder again brings the put-away pages back.');
    // a part that is 0 is left out
    expect(W.import.undo.ask(7, 0)).toBe('Undo puts away the 7 new pages. Pages edited since stay. Importing the same folder again brings the put-away pages back.');
    expect(W.import.undo.ask(1, 0)).toBe('Undo puts away the 1 new page. Pages edited since stay. Importing the same folder again brings the put-away pages back.');
    expect(W.import.undo.ask(0, 3)).toBe('Undo puts back the 3 changed pages as they were. Pages edited since stay.');
    expect(W.import.undo.ask(0, 1)).toBe('Undo puts back the changed page as it was. Pages edited since stay.');
    expect(W.import.undo.ask(0, 0)).toBe('Pages edited since stay.');
    expect(W.import.undo.done(7, 0)).toBe('Undone: the 7 new pages are removed. Import the same notes again to bring them back.');
    expect(W.import.undo.done(1, 0)).toBe('Undone: the new page is removed. Import the same notes again to bring it back.');
    expect(W.import.undo.done(7, 4)).toBe('Undone: the 7 new pages are removed. Import the same notes again to bring them back. The 4 changed pages have their earlier text again.');
    expect(W.import.undo.done(1, 1)).toBe('Undone: the new page is removed. Import the same notes again to bring it back. The changed page has its earlier text again.');
    expect(W.import.undo.done(0, 4)).toBe('Undone: the 4 changed pages have their earlier text again.');
    expect(W.import.undo.done(0, 1)).toBe('Undone: the changed page has its earlier text again.');
    expect(W.import.undo.done(0, 0)).toBe('Undone.');
    expect(W.import.undo.window('6:45 PM tomorrow')).toBe('You can undo this until 6:45 PM tomorrow.');
  });
  it('done', () => {
    expect(W.import.done.line(120, 15)).toBe('Brought in 135 notes: 120 new, 15 updated.');
    expect(W.import.done.line(1, 0)).toBe('Brought in 1 note: 1 new.');
    expect(W.import.done.line(0, 0)).toBe('Nothing new came in.');
  });
  it('a failed import says only what the core guarantees', () => {
    expect(W.import.ended.failed).toBe("This import didn't finish. No notes were brought in.");
  });
});
