// A personal/ wiki folder is never in the gazetteer the memory reflex reads (#1929).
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
const agentWith = (files: Record<string, string>) => {
  const agent = mkdtempSync(join(tmpdir(), 'wikipriv-'))
  made.push(agent)
  for (const [rel, text] of Object.entries(files)) put(agent, rel, text)
  return agent
}

describe('wiki-gazetteer.py', () => {
  it('never lists a note under a personal/ folder, at any depth or case', () => {
    const agent = agentWith({
      'wiki/people/dana-ruiz.md': '---\ntitle: Dana Ruiz\ntype: person\n---\nWork contact.\n',
      'wiki/personal/marisol-quintero.md':
        '---\ntitle: Marisol Quintero\ntype: person\ndescription: my therapist\n---\nx\n',
      'wiki/Personal/a-b.md': '---\ntitle: Aaa Bbb\ntype: person\n---\nx\n',
      'wiki/people/personal/c-d.md': '---\ntitle: Ccc Ddd\ntype: person\n---\nx\n',
    })
    const out = join(agent, 'gaz.json')
    const r = spawnSync(
      'python3',
      [join(KIT, 'scripts/wiki-gazetteer.py'), '--wiki', join(agent, 'wiki'), '--repo', agent, '--out', out, '--quiet'],
      { encoding: 'utf8' },
    )
    expect(r.status).toBe(0)
    const paths: string[] = JSON.parse(readFileSync(out, 'utf8')).notes.map((n: { p: string }) => n.p)
    expect(paths).toContain('wiki/people/dana-ruiz.md')
    expect(paths.filter((p) => /personal/i.test(p))).toEqual([])
  })

  const staleCheck = (version: number | null) => {
    const agent = agentWith({
      'wiki/people/dana-ruiz.md': '---\ntitle: Dana Ruiz\ntype: person\n---\nWork contact.\n',
      // hidden since the fail-closed rule (#2016): what an older build listed must go too
      'wiki/people/oriel-quotedyes.md': '---\ntitle: Oriel Quotedyes\ntype: person\nconfidential: "yes"\n---\nx\n',
    })
    const out = join(agent, 'gaz.json')
    const old: Record<string, unknown> = {
      notes: [
        { p: 'wiki/people/dana-ruiz.md', t: 'Dana Ruiz', d: '', ty: 'person', e: 1, pe: 1 },
        { p: 'wiki/personal/marisol-quintero.md', t: 'Marisol Quintero', d: 'my therapist', ty: 'person', e: 1, pe: 1 },
        { p: 'wiki/people/oriel-quotedyes.md', t: 'Oriel Quotedyes', d: '', ty: 'person', e: 1, pe: 1 },
      ],
      alias: {},
      title: { 'marisol quintero': [1] },
      surname: { quintero: [1] },
      given: {},
    }
    old.version = 1 // what the older builder wrote, and what the reader still requires
    if (version !== null) old.format = version
    writeFileSync(out, JSON.stringify(old))
    const future = new Date(Date.now() + 3_600_000) // newer than every note, so only the content can make it stale
    utimesSync(out, future, future)
    const run = (flag: string) =>
      spawnSync(
        'python3',
        [
          join(KIT, 'scripts/wiki-gazetteer.py'),
          '--wiki',
          join(agent, 'wiki'),
          '--repo',
          agent,
          '--out',
          out,
          flag,
          '--quiet',
        ],
        { encoding: 'utf8' },
      )
    return { out, run }
  }

  it('--if-stale rebuilds an old-format gazetteer.json (no format key) that still lists a personal/ note', () => {
    const { out, run } = staleCheck(null)
    expect(run('--check').stdout).toContain('STALE')
    expect(run('--if-stale').status).toBe(0)
    const g = JSON.parse(readFileSync(out, 'utf8'))
    const paths: string[] = g.notes.map((n: { p: string }) => n.p)
    expect(paths).toEqual(['wiki/people/dana-ruiz.md'])
    expect(JSON.stringify(g)).not.toMatch(/quintero/i)
    expect(run('--check').stdout).toContain('fresh')
  })

  it('--if-stale rebuilds a file at an older format, and a current-format file that lists a personal/ path', () => {
    for (const v of [1, 2]) {
      const { out, run } = staleCheck(v)
      run('--if-stale')
      const paths: string[] = JSON.parse(readFileSync(out, 'utf8')).notes.map((n: { p: string }) => n.p)
      expect(paths).toEqual(['wiki/people/dana-ruiz.md'])
    }
  })
})
