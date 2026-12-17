// A gazetteer.json written before the fail-closed privacy rule (#2016) is rebuilt by --if-stale, so a note it lists that
// the rule now hides is gone, even when every note is older than the file.
// gate-reads: kit/scripts/wiki-gazetteer.py
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const KIT = resolve(__dirname, '..', 'kit')
const made: string[] = []
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
const put = (root: string, rel: string, text: string) => {
  const p = join(root, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
}

describe('wiki-gazetteer.py --if-stale after the fail-closed rule', () => {
  it('drops a confidential: "yes" note that a format-2 file still lists', () => {
    const agent = mkdtempSync(join(tmpdir(), 'wikifmt-'))
    made.push(agent)
    put(agent, 'wiki/people/dana-ruiz.md', '---\ntitle: Dana Ruiz\ntype: person\n---\nWork contact.\n')
    put(
      agent,
      'wiki/people/oriel-quotedyes.md',
      '---\ntitle: Oriel Quotedyes\ntype: person\nconfidential: "yes"\n---\nx\n',
    )
    const out = join(agent, 'gaz.json')
    // what the code before #2016 wrote: format 2 (personal/ pruned), and it listed the quoted-"yes" note
    writeFileSync(
      out,
      JSON.stringify({
        version: 1,
        format: 2,
        notes: [
          { p: 'wiki/people/dana-ruiz.md', t: 'Dana Ruiz', d: '', ty: 'person', e: 1, pe: 1 },
          { p: 'wiki/people/oriel-quotedyes.md', t: 'Oriel Quotedyes', d: '', ty: 'person', e: 1, pe: 1 },
        ],
        alias: {},
        title: { 'oriel quotedyes': [1] },
        surname: { quotedyes: [1] },
        given: {},
      }),
    )
    const future = new Date(Date.now() + 3_600_000) // newer than every note: only the format can make it stale
    utimesSync(out, future, future)
    const r = spawnSync(
      'python3',
      [
        join(KIT, 'scripts/wiki-gazetteer.py'),
        '--wiki',
        join(agent, 'wiki'),
        '--repo',
        agent,
        '--out',
        out,
        '--if-stale',
        '--quiet',
      ],
      { encoding: 'utf8' },
    )
    expect(r.status).toBe(0)
    const paths: string[] = JSON.parse(readFileSync(out, 'utf8')).notes.map((n: { p: string }) => n.p)
    expect(paths).toContain('wiki/people/dana-ruiz.md')
    expect(paths).not.toContain('wiki/people/oriel-quotedyes.md')
  })
})
