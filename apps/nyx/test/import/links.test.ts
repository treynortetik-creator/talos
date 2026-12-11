import { describe, expect, it } from 'vitest';
import { LinkIndex, extractLinks, fileNameAliases, type NoteRef } from '../../src/import/links.ts';
import { counts } from './util.ts';

const links = (body: string) => { const c = counts(); const r = extractLinks(body, c); return { targets: [...r.targets.keys()], r, c }; };
const note = (key: string, title: string, aliases: string[] = []): NoteRef => ({ key, title, aliases, stem: key.replace(/^.*\//, '').replace(/\.md$/i, '') });

describe('extractLinks', () => {
  it('finds [[Title]], [[Title|words]], [[Title#heading]], and counts occurrences', () => {
    const { targets, r } = links('See [[Kiln vent]] and [[Kiln vent|the vent]] and [[Cone chart#Cone 6]] and [[kiln vent]].');
    expect(targets).toEqual(['kiln vent', 'cone chart']);
    expect(r.targets.get('kiln vent')).toBe(3);
  });
  it('embeds are counted and not resolved', () => {
    const { targets, r } = links('![[stall.png]] and ![[Other note]] and [[Real]]');
    expect(targets).toEqual(['real']);
    expect(r.embeds).toBe(2);
  });
  it('heading-only and empty links are counted, not resolved', () => {
    const { targets, r } = links('[[#Top]] [[|x]] [[ ]]');
    expect(targets).toEqual([]);
    expect(r.headingOnly).toBe(3);
  });
  it('leaves links in code fences and inline code alone', () => {
    const body = ['```', '[[In fence]]', '```', '~~~md', '[[In tilde]]', '~~~', '`[[Inline]]` and ``[[Double `tick`]]`` and [[Outside]]', '    ', '````', '```', '[[Still fenced]]', '````', '[[After]]'].join('\n');
    expect(links(body).targets).toEqual(['outside', 'after']);
  });
  it('an unclosed fence hides the rest of the text; an unmatched backtick hides nothing', () => {
    expect(links('a\n```\n[[Hidden]]').targets).toEqual([]);
    expect(links('a ` [[Shown]]').targets).toEqual(['shown']);
  });
  it('unclosed [[ and stray brackets are left alone', () => {
    expect(links('[[Open ended and [[Closed]] and [[Never').targets).toEqual(['closed']);
    expect(links('[[a\nb]]').targets).toEqual([]);
    expect(links('[[[x]]]').targets).toEqual(['x']);
    expect(links('\\[[escaped]]').targets).toEqual([]);
  });
  it('path form, .md suffix, block ids, escaped pipe in tables', () => {
    expect(links('[[kiln/Kiln vent]] [[Cone chart.md]] [[Note#^abc]] | [[Tbl\\|alias]] |').targets).toEqual(['kiln/kiln vent', 'cone chart', 'note', 'tbl']);
  });
  it('NFC and case and spacing are folded', () => expect(links('[[Café   Notes]] [[CAFÉ notes]]').r.targets.get('café notes')).toBe(2));
  it('very long targets are ignored', () => expect(links(`[[${'a'.repeat(400)}]]`).targets).toEqual([]));
  it('does not blow up on a huge unclosed run', () => {
    const t0 = Date.now();
    links('[['.repeat(50000));
    links(`[[${'x'.repeat(200000)}`);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('LinkIndex', () => {
  const notes = [
    note('kiln/Kiln vent.md', 'Kiln vent', ['Flue']),
    note('kiln/kiln-schedule.md', 'Kiln firing schedule'),
    note('glaze/Glaze notes.md', 'Glaze notes'),
    note('archive/Glaze notes.md', 'Glaze notes'),
    note('people/Ana.md', 'Ana Ruiz', ['Ana']),
    note('misc/Ana.md', 'Other Ana'),
  ];
  const idx = new LinkIndex(notes, [{ key: 'studio/Kiln room passwords.md', stem: 'Kiln room passwords', title: undefined, aliases: [] }]);
  it('title, then alias, then file name', () => {
    expect(idx.resolve('kiln vent')).toEqual({ kind: 'title', to: 'kiln/Kiln vent.md' });
    expect(idx.resolve('FLUE')).toEqual({ kind: 'alias', to: 'kiln/Kiln vent.md' });
    expect(idx.resolve('kiln-schedule')).toEqual({ kind: 'filename', to: 'kiln/kiln-schedule.md' });
  });
  it('an ambiguous name is never guessed', () => {
    expect(idx.resolve('glaze notes')).toEqual({ kind: 'ambiguous' });
    // "ana" is an alias of one note and the file name of two: alias level resolves first, and it is unique
    expect(idx.resolve('ana')).toEqual({ kind: 'alias', to: 'people/Ana.md' });
  });
  it('same file name in two folders is ambiguous, path form picks one', () => {
    const i2 = new LinkIndex([note('a/Note.md', 'A one'), note('b/Note.md', 'B one')], []);
    expect(i2.resolve('note')).toEqual({ kind: 'ambiguous' });
    expect(i2.resolve('a/note')).toEqual({ kind: 'path', to: 'a/Note.md' });
    expect(i2.resolve('x/a/note')).toEqual({ kind: 'unresolved' });
  });
  it('path suffix works: folder/Note and a/b/Note', () => {
    const i2 = new LinkIndex([note('a/b/Deep.md', 'Deep one'), note('Top.md', 'Top one')], []);
    expect(i2.resolve('b/deep')).toEqual({ kind: 'path', to: 'a/b/Deep.md' });
    expect(i2.resolve('a/b/deep')).toEqual({ kind: 'path', to: 'a/b/Deep.md' });
    expect(i2.resolve('top')).toEqual({ kind: 'filename', to: 'Top.md' });
  });
  it('a link to a refused file is "refused", not unresolved', () => {
    expect(idx.resolve('kiln room passwords')).toEqual({ kind: 'refused' });
    expect(idx.resolve('studio/kiln room passwords')).toEqual({ kind: 'refused' });
    expect(idx.resolve('nothing here')).toEqual({ kind: 'unresolved' });
  });
  it('a refused file never captures a name an importable note owns', () => {
    const i2 = new LinkIndex([note('a/X.md', 'X')], [{ key: 'b/Y.md', stem: 'Y', title: 'X', aliases: [] }]);
    expect(i2.resolve('x')).toEqual({ kind: 'title', to: 'a/X.md' });
  });
  it('a note can link to itself; cycles resolve like anything else', () => {
    const i2 = new LinkIndex([note('a.md', 'A'), note('b.md', 'B')], []);
    expect(i2.resolve('a')).toEqual({ kind: 'title', to: 'a.md' });
    expect(i2.resolve('b')).toEqual({ kind: 'title', to: 'b.md' });
  });
});

describe('fileNameAliases', () => {
  it('adds the file name when it differs from title and is not already an alias', () => {
    const ns = [note('kiln-schedule.md', 'Kiln firing schedule'), note('Same.md', 'Same'), note('x/Has.md', 'Other', ['has']), note('Fresh.md', 'Another title', ['Else'])];
    const c = counts();
    const m = fileNameAliases(ns, c);
    expect(Object.fromEntries(m)).toEqual({ 'kiln-schedule.md': 'kiln-schedule', 'Fresh.md': 'Fresh' });
    expect(c.filename_aliases_added).toBe(2);
  });
  it('skips when the name is also another note title/alias or another note file name (counted)', () => {
    const ns = [note('a/Glaze.md', 'Glaze one'), note('b/Glaze.md', 'Glaze two'), note('c/Mix.md', 'Mixing'), note('d/m.md', 'Other', ['mix']), note('e/Cone.md', 'Zeta'), note('f/z.md', 'Cone')];
    const c = counts();
    const m = fileNameAliases(ns, c);
    expect(Object.fromEntries(m)).toEqual({ 'd/m.md': 'm', 'f/z.md': 'z' });
    expect(c.filename_aliases_skipped).toBe(4);
  });
  it('is off when asked', () => {
    const c = counts();
    expect(fileNameAliases([note('k.md', 'Kiln')], c, false).size).toBe(0);
    expect(c.filename_aliases_added).toBe(0);
  });
});
