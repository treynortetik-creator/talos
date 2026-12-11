import { afterAll, describe, expect, it } from 'vitest';
import { cpSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADD_FILENAME_ALIAS, applyPlan, buildPlan, checkKey, reviewBy, runImport, unionAliases } from '../../src/import/plan.ts';
import { newCounts } from '../../src/import/common.ts';
import { MemorySink } from './memorySink.ts';
import { cleanupWikis, makeStudioWiki, makeWiki, NOW } from './util.ts';

afterAll(cleanupWikis);
const FIXTURE = makeStudioWiki();
const nonZero = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).filter(([, v]) => v));
const fixtureCopy = () => { const r = makeWiki(); cpSync(FIXTURE, r, { recursive: true }); return r; };

describe('plan over the fixture wiki (dry run, nothing stored yet)', () => {
  const plan = buildPlan(FIXTURE, [], { now: NOW });
  it('counts what the files are', () => {
    expect(nonZero(plan.counts)).toMatchObject({
      files_found: 30, notes_importable: 28, create: 28, empty: 1, refused_secret: 1, secret_file_name: 1,
      tags_ignored: 3, fm_unknown: 3, embeds: 2, people_project_no_alias: 2,
    });
  });
  it('counts how links resolve; ambiguous and refused are never guessed', () => {
    expect(nonZero(plan.counts)).toMatchObject({
      links_total: 36, links_by_title: 26, links_by_alias: 4, links_by_filename: 1, links_by_path: 2,
      links_ambiguous: 1, links_unresolved: 1, links_to_refused: 1, link_pairs: 32, filename_aliases_added: 1,
    });
  });
  it('links: {from, to} pairs, sorted, self links and cycles included, ambiguous and refused absent', () => {
    const has = (from: string, to: string) => plan.links.some((l) => l.from === from && l.to === to);
    expect(has('Home.md', 'studio/Opening hours.md')).toBe(true);
    expect(has('studio/Opening hours.md', 'Home.md')).toBe(true); // cycle, through an alias
    expect(has('kiln/Kiln safety checklist.md', 'kiln/Kiln safety checklist.md')).toBe(true); // self
    expect(has('kiln/Kiln safety checklist.md', 'kiln/Kiln vent.md')).toBe(true);
    expect(has('kiln/Kiln vent.md', 'kiln/Kiln safety checklist.md')).toBe(true);
    expect(has('studio/Clay storage.md', 'kiln/kiln-schedule.md')).toBe(true); // by file name
    expect(has('market/Price list.md', 'market/Market stall plan.md')).toBe(true); // path form
    expect(plan.links.some((l) => l.to.startsWith('archive/') || l.to.includes('passwords'))).toBe(false);
    expect(plan.links.some((l) => l.from === 'classes/Throwing basics.md' && l.to.includes('not a link'))).toBe(false);
    const sorted = [...plan.links].sort((a, b) => (a.from + '\0' + a.to < b.from + '\0' + b.to ? -1 : 1));
    expect(plan.links).toEqual(sorted);
  });
  it('adds the file name as an alias only when it differs from the title', () => {
    const by = Object.fromEntries(plan.items.map((i) => [i.key, i.aliases]));
    expect(by['kiln/kiln-schedule.md']).toEqual(['kiln-schedule']);
    expect(by['kiln/Kiln vent.md']).toEqual(['Flue']);
    expect(by['studio/Visitor tours.md']).toEqual(['Tours']);
    expect(ADD_FILENAME_ALIAS).toBe(true);
  });
  it('the option turns the file-name alias off', () => {
    const off = buildPlan(FIXTURE, [], { now: NOW, addFilenameAlias: false });
    expect(off.counts.filename_aliases_added).toBe(0);
    expect(off.items.find((i) => i.key === 'kiln/kiln-schedule.md')!.aliases).toEqual([]);
    expect(off.counts.links_by_filename).toBe(1); // still counted as resolvable by file name only
  });
  it('dates: frontmatter wins, else file times, never in the future', () => {
    const by = Object.fromEntries(plan.items.map((i) => [i.key, i]));
    expect(by['Home.md'].created).toBe('2025-01-05T00:00:00.000Z');
    expect(by['kiln/kiln-schedule.md'].updated).toBe('2025-02-20T16:00:00.000Z');
    for (const i of plan.items) { expect(Date.parse(i.created)).toBeLessThanOrEqual(NOW); expect(Date.parse(i.updated)).toBeLessThanOrEqual(NOW); expect(Date.parse(i.created)).toBeLessThanOrEqual(Date.parse(i.updated)); }
  });
  it('plan output never has the same key twice', () => expect(new Set(plan.items.map((i) => i.key)).size).toBe(plan.items.length));
});

describe('idempotent against the in-memory sink', () => {
  it('second run changes nothing; counts say unchanged', async () => {
    const root = fixtureCopy();
    const sink = new MemorySink();
    const first = await runImport(root, sink, { apply: true, now: NOW });
    expect(first.counts.written).toBe(28);
    const before = sink.snapshot();
    const callsBefore = sink.calls.length;
    const second = await runImport(root, sink, { apply: true, now: NOW });
    expect(second.counts).toMatchObject({ create: 0, update: 0, unchanged: 28, written: 0 });
    expect(sink.calls.length).toBe(callsBefore);
    expect(sink.snapshot()).toBe(before);
  });
  it('the body is exactly what is in the file after the frontmatter: CRLF, H1, trailing blanks', async () => {
    const text = '---\r\ntitle: T\r\n---\r\n# T\r\n\r\nline  \r\n\r\n';
    const root = makeWiki({ 'x.md': text });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    expect(sink.rows.get('x.md')!.write.body).toBe('# T\r\n\r\nline  \r\n\r\n');
  });
  it('body is stored exactly as parsed: wiki links are left untouched', async () => {
    const root = fixtureCopy();
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    const row = sink.rows.get('Home.md')!.write;
    expect(row.body).toContain('[[Visitor tours|how tours run]]');
    expect(row.body).toContain('[[Glaze mixing ratio#Steps]]');
    expect(sink.rows.get('glaze/Glaze mixing ratio.md')!.write.body).toContain('![[ratio-diagram.png]]');
    expect(row.body).not.toContain('nyx:');
  });
  it('touching a file (new mtime, same content) does not make an update', async () => {
    const root = fixtureCopy();
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    utimesSync(join(root, 'kiln/Kiln vent.md'), new Date('2029-01-01'), new Date('2029-01-01'));
    const again = await runImport(root, sink, { apply: true, now: NOW });
    expect(again.counts).toMatchObject({ update: 0, unchanged: 28, written: 0 });
  });
  it('the order the files were made in does not matter, nor the order the plan is applied in', async () => {
    const names = ['b/two.md', 'a/one.md', 'c.md', 'a/zed.md', 'd/Up.md'];
    const text = (n: string) => `---\ncreated: 2030-01-01\nupdated: 2030-01-02\n---\n# ${n}\n\nSee [[c]] and [[one]].\n`;
    const r1 = makeWiki(Object.fromEntries(names.map((n) => [n, text(n)])));
    const r2 = makeWiki(Object.fromEntries([...names].reverse().map((n) => [n, text(n)])));
    const p1 = buildPlan(r1, [], { now: NOW });
    const p2 = buildPlan(r2, [], { now: NOW });
    expect(p1.items.map((i) => [i.key, i.hash])).toEqual(p2.items.map((i) => [i.key, i.hash]));
    expect(p1.links).toEqual(p2.links);
    const s1 = new MemorySink();
    const s2 = new MemorySink();
    await applyPlan(p1, s1);
    p2.items.reverse();
    await applyPlan(p2, s2);
    expect(s1.snapshot()).toBe(s2.snapshot());
  });
  it('random permutations of the apply order always give the same store (property)', async () => {
    const root = fixtureCopy();
    const ref = new MemorySink();
    await runImport(root, ref, { apply: true, now: NOW });
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let round = 0; round < 5; round++) {
      const plan = buildPlan(root, [], { now: NOW });
      for (let i = plan.items.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [plan.items[i], plan.items[j]] = [plan.items[j], plan.items[i]]; }
      const s = new MemorySink();
      await applyPlan(plan, s);
      expect(s.snapshot()).toBe(ref.snapshot());
      const again = await runImport(root, s, { apply: true, now: NOW });
      expect(again.counts.written).toBe(0);
    }
  });
});

describe('changes after the first import', () => {
  const setup = async () => {
    const root = makeWiki({ 'a.md': '# A\n\nfirst', 'b.md': '# B\n\nfirst', 'c.md': '# C\n\nfirst', 'd.md': '# D\n\nfirst' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    return { root, sink };
  };
  it('changed + untouched in Nyx -> update; the version-bump side is the sink\'s', async () => {
    const { root, sink } = await setup();
    writeFileSync(join(root, 'a.md'), '# A\n\nsecond');
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ update: 1, unchanged: 3, written: 1 });
    expect(sink.rows.get('a.md')!.write.body).toBe('# A\n\nsecond');
  });
  it('H3: the hash is title + frontmatter aliases + body: each alone makes an update', async () => {
    const root = makeWiki({ 'a.md': '---\ntitle: One\naliases: [x]\n---\nbody' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    for (const text of ['---\ntitle: Two\naliases: [x]\n---\nbody', '---\ntitle: Two\naliases: [y]\n---\nbody', '---\ntitle: Two\naliases: [y]\n---\nbody changed']) {
      writeFileSync(join(root, 'a.md'), text);
      const p = await runImport(root, sink, { apply: true, now: NOW });
      expect(p.counts).toMatchObject({ update: 1, written: 1 });
    }
  });
  it('H3: dates and a file-name alias coming or going never cause an update', async () => {
    const root = makeWiki({ 'a-file.md': '---\ntitle: Title A\nupdated: 2025-01-01\n---\nbody' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    expect(sink.rows.get('a-file.md')!.write.aliases).toEqual(['a-file']);
    writeFileSync(join(root, 'a-file.md'), '---\ntitle: Title A\nupdated: 2025-02-02\ncreated: 2020-01-01\n---\nbody');
    let p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ unchanged: 1, update: 0 });
    writeFileSync(join(root, 'other.md'), '---\ntitle: a-file\n---\nclash'); // the file-name alias is now skipped for a-file.md
    p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ unchanged: 1, create: 1, update: 0 });
    expect(p.items.find((i) => i.key === 'a-file.md')!.aliases).toEqual([]);
  });
  it('changed + edited in Nyx -> left alone and counted', async () => {
    const { root, sink } = await setup();
    sink.edit('a.md');
    writeFileSync(join(root, 'a.md'), '# A\n\nsecond');
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ left_edited: 1, update: 0, written: 0 });
    expect(sink.rows.get('a.md')!.write.body).toBe('# A\n\nfirst');
  });
  it('unchanged file edited in Nyx is simply unchanged', async () => {
    const { root, sink } = await setup();
    sink.edit('b.md');
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ unchanged: 4, left_edited: 0 });
  });
  it('archived stays archived, changed or not', async () => {
    const { root, sink } = await setup();
    sink.archive('c.md');
    sink.archive('d.md');
    writeFileSync(join(root, 'c.md'), '# C\n\nchanged');
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ left_archived: 2, written: 0 });
    expect(sink.rows.get('c.md')!.write.body).toBe('# C\n\nfirst');
  });
  it('M4: a file that is still there but refused or unreadable is not "gone"', async () => {
    const { root, sink } = await setup();
    writeFileSync(join(root, 'a.md'), '# A\n\npassword: hunter22\n');
    writeFileSync(join(root, 'b.md'), new Uint8Array([0xff, 0xfe]));
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ gone: 0, refused_secret: 1, non_utf8: 1, written: 0 });
  });
  it('a file gone from the folder: nothing happens, counted as gone', async () => {
    const { root, sink } = await setup();
    const rows = sink.snapshot();
    const { rmSync } = await import('node:fs');
    rmSync(join(root, 'd.md'));
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ gone: 1, written: 0 });
    expect(sink.snapshot()).toBe(rows);
  });
  it('a note renamed in the folder is a new key (path is the key)', async () => {
    const { root, sink } = await setup();
    const { renameSync } = await import('node:fs');
    renameSync(join(root, 'a.md'), join(root, 'a2.md'));
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ create: 1, gone: 1 });
  });
  it('on update the page keeps aliases it already has (union), and a server-added alias is not an edit', async () => {
    const root = makeWiki({ 'n.md': '---\ntitle: New name\naliases: [one]\n---\nfirst' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    sink.serverAlias('n.md', 'Old name'); // the server keeps an old title as an alias; version bump is not a person's edit
    writeFileSync(join(root, 'n.md'), '---\ntitle: New name\naliases: [two]\n---\nsecond');
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ update: 1, left_edited: 0 });
    // existing: one, [filename alias n], Old name; ours: two, n
    expect(sink.rows.get('n.md')!.write.aliases).toEqual(['one', 'n', 'Old name', 'two']);
    const again = await runImport(root, sink, { apply: true, now: NOW });
    expect(again.counts).toMatchObject({ unchanged: 1, written: 0 });
  });
  it('unionAliases: existing first, deduped case-insensitively, stable', () => {
    expect(unionAliases(['Flue', 'b'], ['flue', 'C', 'B', 'c', ''])).toEqual(['Flue', 'b', 'C']);
    expect(unionAliases([], [])).toEqual([]);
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
  it('a NUL in a file is counted and the file is refused', () => {
    const p = buildPlan(makeWiki({ 'n.md': new Uint8Array([0x61, 0, 0x62]), 'ok.md': 'fine' }), [], { now: NOW });
    expect(p.counts).toMatchObject({ binary: 1, notes_importable: 1 });
  });
  it('non-UTF-8 is counted and refused, CRLF and BOM files are fine', () => {
    const root = makeWiki({ 'bad.md': new Uint8Array([0xff, 0xfe, 0x41]), 'crlf.md': '# C\r\n\r\nline\r\nline2', 'bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# B\n\nx')]) });
    const p = buildPlan(root, [], { now: NOW });
    expect(p.counts).toMatchObject({ non_utf8: 1, binary: 0, notes_importable: 2 });
    expect(p.items.find((i) => i.key === 'crlf.md')!.title).toBe('C');
  });
  it('a link to a refused file that is not secret (too big, bad bytes) is counted as refused', () => {
    const root = makeWiki({ 'a.md': 'see [[Bad one]]', 'Bad one.md': new Uint8Array([0xff, 0xff]) });
    expect(buildPlan(root, [], { now: NOW }).counts.links_to_refused).toBe(1);
  });
  it('people/project suggestion: needs no alias; never a refusal', () => {
    const root = makeWiki({ 'People/A.md': 'x', 'People/B.md': '---\naliases: [bb]\n---\nx', 'x/c.md': '---\ntags: [people]\n---\nx', 'projects/D.md': 'x', 'other/E.md': 'x' });
    const p = buildPlan(root, [], { now: NOW });
    expect(p.counts).toMatchObject({ people_project_no_alias: 3, notes_importable: 5 });
  });
  it('the Sink is only used for what was planned: dry run never writes', async () => {
    const sink = new MemorySink();
    const p = await runImport(FIXTURE, sink, { now: NOW });
    expect(sink.calls).toEqual([]);
    expect(p.counts.written).toBe(0);
  });
  it('apply without a sink is a coded error', async () => {
    await expect(runImport(FIXTURE, null, { apply: true })).rejects.toThrow('no_sink');
  });
});

describe('what is sent to the sink', () => {
  it('writes in chunks; an item that is stale or failed does not stop the others', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 120; i++) files[`n${String(i).padStart(3, '0')}.md`] = `# N${i}\n\ntext ${i}`;
    const root = makeWiki(files);
    const sink = new MemorySink();
    sink.failOn = 'n007.md';
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(sink.chunks).toEqual([50, 50, 20]);
    expect(p.counts).toMatchObject({ written: 119, failed: 1 });
  });
  it('an archived page is never sent, never counted as created or changed, and no op ever carries bring_back', async () => {
    const root = makeWiki({ 'a.md': '# A\n\none', 'b.md': '# B\n\none' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    sink.archive('a.md');
    writeFileSync(join(root, 'a.md'), '# A\n\nchanged');
    sink.ops = [];
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ left_archived: 1, create: 0, update: 0, written: 0, unchanged: 1 });
    expect(sink.ops).toEqual([]);
    expect(sink.rows.get('a.md')!.archived).toBe(true);
    writeFileSync(join(root, 'b.md'), '# B\n\nchanged');
    await runImport(root, sink, { apply: true, now: NOW });
    for (const op of sink.ops) {
      expect(Object.keys(op).sort()).toEqual(['kind', 'note']);
      expect(Object.keys(op.note).sort()).toEqual(['aliases', 'body', 'checkedDate', 'created', 'hash', 'key', 'oneLine', 'reviewBy', 'source', 'sourceDate', 'staleAfter', 'superseded', 'title', 'updated']);
      expect(JSON.stringify(op)).not.toContain('bring_back');
    }
  });
});

describe('B5: a page stamped by another wiki is left alone', () => {
  it('counted as left_foreign_wiki, never created, updated or written', async () => {
    const root = makeWiki({ 'a.md': '# A\n\nx', 'b.md': '# B\n\nx' });
    const p = buildPlan(root, [{ key: 'a.md', hash: 'whatever', archived: false, editedInNyx: false, foreign: true }], { now: NOW });
    expect(p.counts).toMatchObject({ left_foreign_wiki: 1, create: 1, update: 0, unchanged: 0 });
    expect(p.items.find((i) => i.key === 'a.md')!.action).toBe('left_foreign');
    const sink = new MemorySink();
    await applyPlan(p, sink);
    expect(sink.calls).toEqual(['create:b.md']);
  });
});

describe('what is allowed into a page key', () => {
  const refused = (key: string) => { const c = newCounts(); return { no: checkKey(key, c), c }; };
  it('every path segment is checked, not just the file name', () => {
    expect(refused('passwords/notes.md').c.secret_file_name).toBe(1);
    expect(refused('ok/Bitwarden export/list.md').c.secret_file_name).toBe(1);
    expect(refused('ok/fine.md').no).toBe(false);
    expect(refused('login/notes.md').no).toBe(false); // a folder called login is fine
    expect(refused('Keys/notes.md').no).toBe(false); // so is Keys, alone
    for (const dir of ['Logins', 'API tokens', 'API keys', 'Work secrets']) expect(refused(`${dir}/notes.md`).c.secret_file_name).toBe(1);
    expect(refused('secrets/notes.md').c.secret_file_name).toBe(1);
    expect(refused('notes/Secret santa.md').no).toBe(false);
  });
  it('the key text itself is scanned for secrets', () => {
    const tok = ['gh', 'p_', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5'].join('');
    expect(refused(`notes/${tok}.md`).c.secret_token_prefix).toBe(1);
  });
  it('names with control characters are refused and counted', () => {
    expect(refused('a/b\u0007c.md').c.bad_name).toBe(1);
    expect(refused('a\nb.md').c.bad_name).toBe(1);
  });
  it('a path too long for the index is refused and counted, not failed for ever', () => {
    const long = `${'d'.repeat(200)}/`.repeat(13) + 'n.md';
    expect(refused(long).c.path_too_long).toBe(1);
    expect(refused('é'.repeat(1300) + '.md').c.path_too_long).toBe(1); // bytes, not characters
    expect(refused('d'.repeat(200) + '/n.md').no).toBe(false);
  });
  it('text too big for the search index is refused and counted', () => {
    const p = buildPlan(makeWiki({ 'big.md': 'x'.repeat(600_000), 'ok.md': 'fine' }), [], { now: NOW });
    expect(p.counts).toMatchObject({ text_too_big: 1, notes_importable: 1 });
  });
});

describe('mapped header keys in the plan', () => {
  const hdr = (lines: string[], body = 'text') => `---\n${lines.join('\n')}\n---\n${body}`;
  it('one line, source label with the path, source date, review date from stale_after', async () => {
    const root = makeWiki({ 'k/a.md': hdr(['description: The firing plan', 'source: The kiln manual', 'sourced: 2025-02-03', 'stale_after: 2999-03-04', 'status: draft']), 'k/b.md': 'plain' });
    const sink = new MemorySink();
    const p = await runImport(root, sink, { apply: true, now: NOW });
    const by = Object.fromEntries(sink.ops.map((o) => [o.note.key, o.note]));
    expect(by['k/a.md']).toMatchObject({ oneLine: 'The firing plan', source: 'The kiln manual (wiki: k/a.md)', sourceDate: '2025-02-03', reviewBy: '2999-03-04', staleAfter: '2999-03-04', superseded: false, body: 'text' });
    expect(by['k/b.md']).toMatchObject({ oneLine: null, source: 'wiki: k/b.md', sourceDate: null, staleAfter: null, superseded: false });
    expect(p.counts).toMatchObject({ fm_description: 1, fm_stale_after: 1, fm_source: 1, fm_source_date: 1, fm_dropped_notes: 1, fm_dropped_keys: 1 });
  });
  it('the hash includes one line, stale_after and the superseded flag: each alone makes an update; dates still do not', async () => {
    const root = makeWiki({ 'a.md': hdr(['description: one', 'stale_after: 2999-01-01']) });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    for (const lines of [['description: two', 'stale_after: 2999-01-01'], ['description: two', 'stale_after: 2999-02-02'], ['description: two', 'stale_after: 2999-02-02', 'status: superseded']]) {
      writeFileSync(join(root, 'a.md'), hdr(lines));
      const p = await runImport(root, sink, { apply: true, now: NOW });
      expect(p.counts).toMatchObject({ update: 1, written: 1 });
    }
    writeFileSync(join(root, 'a.md'), hdr(['description: two', 'stale_after: 2999-02-02', 'status: superseded', 'updated: 2025-01-01']));
    expect((await runImport(root, sink, { apply: true, now: NOW })).counts).toMatchObject({ update: 0 }); // (the page is archived now)
  });
  it('a superseded note is imported archived; a second run changes nothing', async () => {
    const root = makeWiki({ 'old.md': hdr(['superseded_by: new']), 'live.md': 'live' });
    const sink = new MemorySink();
    const first = await runImport(root, sink, { apply: true, now: NOW });
    expect(first.counts).toMatchObject({ archive_on_insert: 1, written: 2, fm_superseded: 1 });
    expect(sink.rows.get('old.md')!.archived).toBe(true);
    expect(sink.rows.get('live.md')!.archived).toBe(false);
    const calls = sink.calls.length;
    const second = await runImport(root, sink, { apply: true, now: NOW });
    expect(second.counts).toMatchObject({ left_archived: 1, unchanged: 1, written: 0, create: 0, update: 0 });
    expect(sink.calls.length).toBe(calls);
  });
  it('a live page whose file becomes superseded is archived, if the person has not touched it', async () => {
    const root = makeWiki({ 'a.md': hdr(['status: active']), 'b.md': hdr(['status: active']) });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    sink.edit('b.md');
    writeFileSync(join(root, 'a.md'), hdr(['status: Superseded']));
    writeFileSync(join(root, 'b.md'), hdr(['status: Superseded']));
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ archive_on_update: 1, update: 1, left_edited: 1, written: 1 });
    expect(sink.rows.get('a.md')!.archived).toBe(true);
    expect(sink.rows.get('b.md')!.archived).toBe(false);
  });
  it('a file that stops being superseded: the page stays archived, counted, and never brought back', async () => {
    const root = makeWiki({ 'a.md': hdr(['status: superseded']) });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    writeFileSync(join(root, 'a.md'), hdr(['status: active'], 'changed'));
    sink.ops = [];
    const p = await runImport(root, sink, { apply: true, now: NOW });
    expect(p.counts).toMatchObject({ left_archived: 1, archived_not_superseded: 1, written: 0 });
    expect(sink.ops).toEqual([]);
    expect(sink.rows.get('a.md')!.archived).toBe(true);
  });
});

describe('header links in the plan', () => {
  it('the links of a header key are in the body, counted as links, in the hash; a second run changes nothing', async () => {
    const root = makeWiki({ 'a.md': '---\ntitle: Note A\nup: [[Home]]\n---\nbody', 'Home.md': '# Home\n\ntext' });
    const sink = new MemorySink();
    const first = await runImport(root, sink, { apply: true, now: NOW });
    expect(sink.rows.get('a.md')!.write.body).toBe('up: [[Home]]\n\nbody');
    expect(first.counts).toMatchObject({ fm_links_to_body: 1, links_total: 1, links_by_title: 1, link_pairs: 1 });
    expect(first.links).toEqual([{ from: 'a.md', to: 'Home.md' }]);
    expect((await runImport(root, sink, { apply: true, now: NOW })).counts).toMatchObject({ unchanged: 2, written: 0 });
    writeFileSync(join(root, 'a.md'), '---\ntitle: Note A\nup: [[Home]], [[Other]]\n---\nbody');
    expect((await runImport(root, sink, { apply: true, now: NOW })).counts).toMatchObject({ update: 1, written: 1 });
  });
});

describe('long description and source in the plan', () => {
  const hdr = (lines: string[], body = 'text') => `---\n${lines.join('\n')}\n---\n${body}`;
  const long = `Opening sentence of the note. ${'more words here '.repeat(30).trim()}.`;
  const src = `The big kiln manual ${'chapter heading '.repeat(12).trim()}`;
  it('one line, the full text in the body, a shortened source label; a second run changes nothing; the hash covers them', async () => {
    const root = makeWiki({ 'k/a.md': hdr([`description: ${long}`, `source: ${src}`]) });
    const sink = new MemorySink();
    const first = await runImport(root, sink, { apply: true, now: NOW });
    const note = sink.ops[0].note;
    expect(note.oneLine).toBe('Opening sentence of the note.');
    expect(note.body).toBe(`${long}\n\nSource: ${src}\n\ntext`);
    expect(note.source).toMatch(/^The big kiln manual .*\u2026 \(wiki: k\/a\.md\)$/);
    expect([...note.source.split(' (wiki:')[0]].length).toBeLessThanOrEqual(121);
    expect(first.counts).toMatchObject({ fm_description_to_body: 1, fm_source_to_body: 1 });
    const second = await runImport(root, sink, { apply: true, now: NOW });
    expect(second.counts).toMatchObject({ unchanged: 1, update: 0, written: 0 });
    writeFileSync(join(root, 'k/a.md'), hdr([`description: ${long} Changed ending.`, `source: ${src}`]));
    expect((await runImport(root, sink, { apply: true, now: NOW })).counts).toMatchObject({ update: 1, written: 1 }); // body and one line moved
  });
  it('the secret check still sees the whole file: a secret in a long description refuses the note', () => {
    const p = buildPlan(makeWiki({ 'a.md': hdr([`description: ${long} password: hunter22`]) }), [], { now: NOW });
    expect(p.counts).toMatchObject({ refused_secret: 1, notes_importable: 0 });
  });
});

describe('what the page gets besides text', () => {
  it('checked date = the note\'s updated day; review date = the later of that + 180 days and the import day + 30 days', async () => {
    // NOW is 2031-06-01: import day + 30 = 2031-07-01
    const root = makeWiki({ 'old.md': '---\nupdated: 2025-03-05\n---\nx', 'recent.md': '---\nupdated: 2031-05-20\n---\nx' });
    const sink = new MemorySink();
    await runImport(root, sink, { apply: true, now: NOW });
    const by = Object.fromEntries(sink.ops.map((o) => [o.note.key, o.note]));
    expect(by['old.md']).toMatchObject({ checkedDate: '2025-03-05', reviewBy: '2031-07-01' }); // old notes arrive due soon, not long overdue
    expect(by['recent.md']).toMatchObject({ checkedDate: '2031-05-20', reviewBy: '2031-11-16' }); // 2031-05-20 + 180 days
  });
  it('an unknown checked date stays null, and so does the review date', () => {
    expect(reviewBy(null, NOW)).toBeNull();
    expect(reviewBy('2025-03-05', NOW)).toBe('2031-07-01');
  });
});

describe('refused high-entropy notes are counted by shape', () => {
  it('a credential field in a URL is the url shape; a random token elsewhere is the other shape; plain URLs are imported', () => {
    const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const tok = (n: number, k: number) => {
      let a = 0x9e3779b9 + k;
      return Array.from({ length: n }, () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ALNUM[((t ^ (t >>> 14)) >>> 0) % ALNUM.length]; }).join('');
    };
    const root = makeWiki({
      'u.md': `link https://api.example-assets.test/v1/data?token=${tok(40, 1)}`,
      'o.md': `value ${tok(48, 2)} end`,
      'ok.md': `photo https://cdn.example-assets.test/img/${tok(48, 3)}.png`,
    });
    const p = buildPlan(root, [], { now: NOW });
    expect(p.counts).toMatchObject({ secret_high_entropy: 2, high_entropy_url: 1, high_entropy_other: 1, refused_secret: 2, notes_importable: 1 });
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
  it('apply writes an allowed note (the secret check is not run again for it); unlisted secrets stay refused', async () => {
    const root = makeWiki(files);
    const sink = new MemorySink();
    const p = await runImport(root, sink, { apply: true, now: NOW, allow: new Set(['pw.md']) });
    expect(p.counts).toMatchObject({ written: 2, allowed_by_owner: 1, refused_secret: 2 });
    expect([...sink.rows.keys()].sort()).toEqual(['clean.md', 'pw.md']);
  });
  it('the plan lists what was refused, with reason codes only', () => {
    const p = buildPlan(makeWiki(files), [], { now: NOW });
    expect(p.refused).toEqual([{ key: 'other.md', reasons: ['credential_line'] }, { key: 'passwords.md', reasons: ['file_name'] }, { key: 'pw.md', reasons: ['file_name'] }]);
  });
});

describe('account and ID numbers', () => {
  it('are imported and only counted', () => {
    const root = makeWiki({ 'card.md': '# Card\n\nVisa 4111 1111 1111 1111', 'iban.md': 'IBAN GB82 WEST 1234 5698 7654 32', 'plain.md': 'nothing' });
    const p = buildPlan(root, [], { now: NOW });
    expect(p.counts).toMatchObject({ account_like: 2, notes_importable: 3, refused_secret: 0 });
  });
  it('a card number that comes with a CVV or PIN is refused', () => {
    const p = buildPlan(makeWiki({ 'card.md': 'Visa 4111 1111 1111 1111 cvv 123' }), [], { now: NOW });
    expect(p.counts).toMatchObject({ refused_secret: 1, secret_card_number: 1, account_like: 0, notes_importable: 0 });
  });
});

describe('crafted 1 MB files', () => {
  const MB = 1_000_000;
  const files: Record<string, string> = {
    'ticks.md': '`'.repeat(MB),
    'brackets.md': '[['.repeat(MB / 2),
    'fm-spaces.md': `---\na${' '.repeat(MB)}\n---\nbody`,
    'fm-value-spaces.md': `---\ntitle: x${' '.repeat(MB)}\n---\nbody`,
    'fm-keys.md': `---\n${'k: v\n'.repeat(MB / 5)}---\nbody`,
    'h1-spaces.md': `#${' '.repeat(MB)}`,
    'h1-hashes.md': `# a ${'# '.repeat(MB / 2)}`,
    'fences.md': '```\n'.repeat(MB / 4),
    'pipes.md': '| a |\n|---|\n'.repeat(MB / 12),
    'links.md': '[[a]] '.repeat(MB / 6),
    'long-line.md': `${'word '.repeat(MB / 5)}`,
    'crlf.md': 'a\r\n'.repeat(MB / 3),
  };
  it('each is planned well under a second', () => {
    const root = makeWiki(files);
    const t0 = performance.now();
    const p = buildPlan(root, [], { now: NOW });
    const ms = performance.now() - t0;
    expect(p.counts.files_found).toBe(Object.keys(files).length);
    expect(ms).toBeLessThan(6000); // twelve files, so under half a second each on a loaded machine
  });
});

describe('limits', () => {
  it('many notes: links to itself, cycles, and a long chain are fine', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i++) files[`n${i}.md`] = `# N${i}\n\n[[N${i}]] [[N${(i + 1) % 300}]] [[N${(i + 299) % 300}]]\n`;
    const p = buildPlan(makeWiki(files), [], { now: NOW });
    expect(p.counts).toMatchObject({ notes_importable: 300, links_total: 900, link_pairs: 900 });
  });
});
