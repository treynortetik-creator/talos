// wiki-search.sh skips personal/ and hidden wiki folders (#1931).
// gate-reads: kit/scripts/wiki-search.sh
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

describe('wiki-search.sh', () => {
  it('does not return notes from personal/ or hidden folders, and still finds work notes', () => {
    const agent = agentWith({
      'wiki/people/dana-ruiz.md': '---\ntitle: Dana Ruiz\n---\nWork contact, Quintero account.\n',
      'wiki/personal/therapy.md': '---\ntitle: Therapy\n---\nSession with Dr Quintero.\n',
      'wiki/Personal/more.md': 'Quintero again\n',
      'wiki/people/personal/deep.md': 'Quintero deep\n',
      'wiki/.trash/old-vendor.md': '---\ntitle: Old\n---\nQuintero Supplies was dropped.\n',
      'wiki/people/.obsidian/x.md': 'Quintero hidden\n',
    })
    const s = spawnSync('bash', [join(KIT, 'scripts/wiki-search.sh'), 'quintero', join(agent, 'wiki')], {
      encoding: 'utf8',
    })
    expect(s.stdout).toContain('dana-ruiz.md')
    expect(s.stdout).toContain('1 note(s) matched')
    expect(s.stdout).toContain('searched 1 notes')
    for (const bad of ['therapy.md', 'more.md', 'deep.md', 'old-vendor.md', '.obsidian'])
      expect(s.stdout).not.toContain(bad)
  })

  const search = (wiki: string) =>
    spawnSync('bash', [join(KIT, 'scripts/wiki-search.sh'), 'quintero', wiki], { encoding: 'utf8' })
  const base = {
    'wiki/people/dana-ruiz.md': 'Work contact, Quintero account.\n',
    'wiki/personal/therapy.md': 'Session with Dr Quintero.\n',
    'wiki/.trash/old-vendor.md': 'Quintero Supplies was dropped.\n',
  }

  it('still hides personal/ when the wiki path has a trailing slash', () => {
    const agent = agentWith(base)
    const s = search(`${join(agent, 'wiki')}/`)
    expect(s.stdout).toContain('dana-ruiz.md')
    expect(s.stdout).toContain('searched 1 notes')
    expect(s.stdout).not.toContain('therapy.md')
    expect(s.stdout).not.toContain('old-vendor.md')
  })

  it('still hides personal/ when the wiki path contains glob characters', () => {
    const agent = agentWith({})
    const wiki = join(agent, 'My [work] *wiki?')
    for (const [rel, text] of Object.entries(base)) put(wiki, rel.replace(/^wiki\//, ''), text)
    const s = search(wiki)
    expect(s.stdout).toContain('dana-ruiz.md')
    expect(s.stdout).toContain('searched 1 notes')
    expect(s.stdout).not.toContain('therapy.md')
    expect(s.stdout).not.toContain('old-vendor.md')
  })

  it('does not list or read a symlinked note that points into personal/', () => {
    const agent = agentWith(base)
    symlinkSync(join(agent, 'wiki/personal/therapy.md'), join(agent, 'wiki/people/shortcut.md'))
    const s = search(join(agent, 'wiki'))
    expect(s.stdout).toContain('1 note(s) matched')
    expect(s.stdout).not.toContain('shortcut.md')
    expect(s.stdout).not.toContain('therapy.md')
  })

  it('keeps skipping examples/, underscore files and README.md', () => {
    const agent = agentWith({
      ...base,
      'wiki/examples/fake-person.md': 'Quintero fixture\n',
      'wiki/people/examples/inner.md': 'Quintero fixture two\n',
      'wiki/_index.md': 'Quintero index\n',
      'wiki/people/README.md': 'Quintero readme\n',
    })
    const s = search(join(agent, 'wiki'))
    expect(s.stdout).toContain('1 note(s) matched')
    for (const bad of ['fake-person', 'inner.md', '_index', 'README']) expect(s.stdout).not.toContain(bad)
  })
})
