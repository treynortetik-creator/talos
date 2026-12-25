import { afterAll, describe, expect, it } from 'vitest';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyPlan, buildPlan, runImport } from '../../src/import/plan.ts'
import { MemorySink } from './memorySink.ts';
import { cleanupWikis, makeWiki, NOW } from './util.ts'

afterAll(cleanupWikis);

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
  it('matches the path exactly (NFC), not by prefix, case or name', () => {
    const root = makeWiki({ 'd/caf\u00e9 pw.md': 'password: hunter22', 'd/other.md': 'password: hunter22' });
    const p = buildPlan(root, [], { now: NOW, allow: new Set(['d/cafe\u0301 pw.md'.normalize('NFC'), 'D/other.md', 'd/oth', 'other.md']) });
    expect(p.counts).toMatchObject({ allowed_by_owner: 1, refused_secret: 1 });
  });
});

