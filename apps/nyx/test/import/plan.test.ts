import { afterAll, describe, expect, it } from 'vitest';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyPlan, buildPlan, checkKey, runImport } from '../../src/import/plan.ts';
import { newCounts } from '../../src/import/common.ts';
import { MemorySink } from './memorySink.ts';
import { cleanupWikis, makeStudioWiki, makeWiki, NOW } from './util.ts';

afterAll(cleanupWikis);
const FIXTURE = makeStudioWiki();
const nonZero = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).filter(([, v]) => v));

describe('plan over the fixture wiki (dry run, nothing stored yet)', () => {
  const plan = buildPlan(FIXTURE, [], { now: NOW });
  it('counts how links resolve; ambiguous and refused are never guessed', () => {
    expect(nonZero(plan.counts)).toMatchObject({
      links_total: 36, links_by_title: 26, links_by_alias: 4, links_by_filename: 1, links_by_path: 2,
      links_ambiguous: 1, links_unresolved: 1, links_to_refused: 1, link_pairs: 32, filename_aliases_added: 1,
    });
  });
});

describe('idempotent against the in-memory sink', () => {
  it('the body is exactly what is in the file after the frontmatter: CRLF, H1, trailing blanks', async () => {
    const text = '---\r\ntitle: T\r\n---\r\n# T\r\n\r\nline  \r\n\r\n';
    const root = makeWiki({ 'x.md': text });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    expect(sink.rows.get('x.md')!.write.body).toBe('# T\r\n\r\nline  \r\n\r\n');
  });
});

describe('changes after the first import', () => {
  const setup = async () => {
    const root = makeWiki({ 'a.md': '# A\n\nfirst', 'b.md': '# B\n\nfirst', 'c.md': '# C\n\nfirst', 'd.md': '# D\n\nfirst' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    return { root, sink };
  };
  it('M4: a file that is still there but refused or unreadable is not "gone"', async () => {
    const { root, sink } = await setup();
    writeFileSync(join(root, 'a.md'), '# A\n\npassword: hunter22\n');
    writeFileSync(join(root, 'b.md'), new Uint8Array([0xff, 0xfe]));
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ gone: 0, refused_secret: 1, non_utf8: 1, written: 0 });
  });
  it('a file edited between plan and apply is skipped and counted, not written', async () => {
    const root = makeWiki({ 'a.md': '# A\n\nfirst', 'b.md': '# B\n\nfirst' });
    const sink = new MemorySink();
    const plan = buildPlan(root, [], { now: NOW });
    writeFileSync(join(root, 'a.md'), '# A\n\nraced');
    await applyPlan(plan, sink);
    expect(plan.counts).toMatchObject({ changed_since_plan: 1, written: 1 });
    expect([...sink.rows.keys()]).toEqual(['b.md']);
  });
  it('a file that became a secret between plan and apply is not written (the secret check runs again at apply)', async () => {
    const root = makeWiki({ 'a.md': '# A\n\nfirst', 'b.md': '# B\n\nfirst' });
    const plan = buildPlan(root, [], { now: NOW });
    // same title and body as planned plus a secret line would change the hash; make the change invisible to the hash by
    // putting the secret in the frontmatter, which is not part of the body or the title
    writeFileSync(join(root, 'a.md'), '---\npassword: hunter22\n---\n# A\n\nfirst');
    const sink = new MemorySink();
    await applyPlan(plan, sink);
    expect(plan.counts).toMatchObject({ changed_since_plan: 1, written: 1 });
    expect([...sink.rows.keys()]).toEqual(['b.md']);
  });
  it('a file that turned into a symlink between plan and apply is skipped', async () => {
    const outside = makeWiki({ 'o.md': '# O\n\noutside text' });
    const root = makeWiki({ 'a.md': '# A\n\nfirst' });
    const plan = buildPlan(root, [], { now: NOW });
    const { unlinkSync } = await import('node:fs');
    unlinkSync(join(root, 'a.md'));
    symlinkSync(join(outside, 'o.md'), join(root, 'a.md'));
    const sink = new MemorySink();
    await applyPlan(plan, sink);
    expect(plan.counts).toMatchObject({ changed_since_plan: 1, written: 0 });
    expect(sink.rows.size).toBe(0);
  });
  it('a failing write is counted and the rest go on; the error text is not kept', async () => {
    const root = makeWiki({ 'a.md': '# A\n\nx', 'b.md': '# B\n\nx', 'c.md': '# C\n\nx' });
    const sink = new MemorySink();
    sink.failOn = 'b.md';
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ failed: 1, written: 2 });
    expect(JSON.stringify(p.counts)).not.toContain('boom');
  });
});

describe('refusals', () => {
  it('a wiki with secrets: counted per reason, never imported, links to them are "refused"', async () => {
    const tok = ['gh', 'p_', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5'].join('');
    const root = makeWiki({
      'ok.md': '# Ok\n\nSee [[Leaky]] and [[Pw]].\n',
      'leaky.md': `# Leaky\n\nthe token is ${tok}\n`,
      'plainline.md': '# Pw\n\npassword: hunter22\n',
      'passwords.md': '# Pw list\n\nnothing here\n',
      'prose.md': '# Prose\n\nChange your password monthly.\n',
    });
    const p = buildPlan(root, [], { now: NOW });
    expect(nonZero(p.counts)).toMatchObject({ refused_secret: 3, secret_token_prefix: 1, secret_credential_line: 2, secret_file_name: 1, notes_importable: 2, links_to_refused: 2 });
    expect(p.items.map((i) => i.key)).toEqual(['ok.md', 'prose.md']);
  });
  it('only a truly empty file is "empty"; whitespace-only, frontmatter-only and H1-only notes are kept', () => {
    const root = makeWiki({ 'e1.md': '', 'e2.md': '  \n\n', 'e3.md': '---\ntitle: T\n---\n', 'e4.md': '# Only a title', 'e5.md': '\ufeff', 'real.md': 'text' });
    const p = buildPlan(root, [], { now: NOW });
    expect(p.counts).toMatchObject({ empty: 2, notes_importable: 4 }); // e1 and the BOM-only e5
  });
  it('non-UTF-8 is counted and refused, CRLF and BOM files are fine', () => {
    const root = makeWiki({ 'bad.md': new Uint8Array([0xff, 0xfe, 0x41]), 'crlf.md': '# C\r\n\r\nline\r\nline2', 'bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# B\n\nx')]) });
    const p = buildPlan(root, [], { now: NOW });
    expect(p.counts).toMatchObject({ non_utf8: 1, binary: 0, notes_importable: 2 });
    expect(p.items.find((i) => i.key === 'crlf.md')!.title).toBe('C');
  });
});

describe('what is allowed into a page key', () => {
  const refused = (key: string) => { const c = newCounts(); return { no: checkKey(key, c), c }; };
  it('the key text itself is scanned for secrets', () => {
    const tok = ['gh', 'p_', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5'].join('');
    expect(refused(`notes/${tok}.md`).c.secret_token_prefix).toBe(1);
  });
});

describe('long description and source in the plan', () => {
  const hdr = (lines: string[], body = 'text') => `---\n${lines.join('\n')}\n---\n${body}`;
  const long = `Opening sentence of the note. ${'more words here '.repeat(30).trim()}.`;
  it('the secret check still sees the whole file: a secret in a long description refuses the note', () => {
    const p = buildPlan(makeWiki({ 'a.md': hdr([`description: ${long} password: hunter22`]) }), [], { now: NOW });
    expect(p.counts).toMatchObject({ refused_secret: 1, notes_importable: 0 });
  });
});

describe('--allow: an owner-listed path skips only the secret refusal', () => {
  const files = { 'pw.md': '# Pw\n\npassword: hunter22\n', 'passwords.md': '# Names only\n\nnothing here\n', 'clean.md': '# Clean\n\nfine\n', 'other.md': '# Other\n\npassword: hunter33\n' };
  it('the listed notes are imported and counted allowed_by_owner; unlisted ones stay refused; a clean listed note is not counted', () => {
    const p = buildPlan(makeWiki(files), [], { now: NOW, allow: new Set(['pw.md', 'passwords.md', 'clean.md']) });
    expect(p.counts).toMatchObject({ allowed_by_owner: 2, allow_entries: 3, refused_secret: 1, notes_importable: 3, secret_credential_line: 1 });
    expect(p.items.map((i) => i.key)).toEqual(['clean.md', 'passwords.md', 'pw.md']);
  });
  it('matches the path exactly (NFC), not by prefix, case or name', () => {
    const root = makeWiki({ 'd/caf\u00e9 pw.md': 'password: hunter22', 'd/other.md': 'password: hunter22' });
    const p = buildPlan(root, [], { now: NOW, allow: new Set(['d/cafe\u0301 pw.md'.normalize('NFC'), 'D/other.md', 'd/oth', 'other.md']) });
    expect(p.counts).toMatchObject({ allowed_by_owner: 1, refused_secret: 1 });
  });
  it('only the secret refusal: a name with control characters or an unreadable file is still refused', () => {
    const p = buildPlan(makeWiki({ 'bin.md': new Uint8Array([0xff, 0xfe]) }), [], { now: NOW, allow: new Set(['bin.md']) });
    expect(p.counts).toMatchObject({ non_utf8: 1, notes_importable: 0, allowed_by_owner: 0 });
    const c = newCounts();
    expect(checkKey('a\u0007b.md', c, { allowSecret: true })).toBe(true);
  });
});

describe('account and ID numbers', () => {
  it('a card number that comes with a CVV or PIN is refused', () => {
    const p = buildPlan(makeWiki({ 'card.md': 'Visa 4111 1111 1111 1111 cvv 123' }), [], { now: NOW });
    expect(p.counts).toMatchObject({ refused_secret: 1, secret_card_number: 1, account_like: 0, notes_importable: 0 });
  });
});

