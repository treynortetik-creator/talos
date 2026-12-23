// wiki-search.sh skips personal/ and hidden wiki folders (#1931), and only the shipped examples/ folder (#2312).
// gate-reads: kit/scripts/wiki-search.sh
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

  it('keeps skipping wiki/examples/, underscore files and README.md, and finds an examples/ folder of your own', () => {
    const agent = agentWith({
      ...base,
      'wiki/examples/fake-person.md': 'Quintero fixture\n',
      'wiki/examples/people/fake-deep.md': 'Quintero fixture\n',
      'wiki/people/examples/inner.md': 'Quintero sample letter\n',
      'wiki/people/examples/personal/vault.md': 'Quintero private\n',
      'wiki/_index.md': 'Quintero index\n',
      'wiki/people/README.md': 'Quintero readme\n',
    })
    for (const wiki of [join(agent, 'wiki'), `${join(agent, 'wiki')}/`]) {
      const s = search(wiki)
      expect(s.stdout).toContain('2 note(s) matched')
      expect(s.stdout).toContain('searched 2 notes')
      expect(s.stdout).toContain('people/examples/inner.md')
      for (const bad of ['fake-', 'vault.md', '_index', 'README']) expect(s.stdout).not.toContain(bad)
    }
  })

  // The folders left out are the ones kit/scripts/memory/corpus.py leaves out, so this search and recall.py agree (#2312).
  const inAgent = (agent: string, ...folder: string[]) => {
    const s = spawnSync('bash', [join(agent, 'scripts/wiki-search.sh'), 'quintero', ...folder], {
      cwd: agent,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: '' },
    })
    const found = s.stdout.split('\n').filter((l) => l.startsWith('  ') && l.endsWith('.md'))
    return found.map((l) => l.trim().replace(/^\.\//, '')).sort()
  }
  const installed = (layout: 1 | 2, files: string[]) => {
    const agent = agentWith(Object.fromEntries(files.map((f) => [f, 'Quintero\n'])))
    writeFileSync(join(agent, '.talos-version'), layout === 2 ? 'version=1\nlayout=2\n' : 'version=1\n')
    mkdirSync(join(agent, 'scripts'))
    for (const f of ['wiki-search.sh', '_agent_root.py', '_talos_layout.py', '_talos_py.sh'])
      copyFileSync(join(KIT, 'scripts', f), join(agent, 'scripts', f))
    return agent
  }

  it.each([
    [1, 'wiki'],
    [2, 'memory/wiki'],
  ] as const)('layout %i: leaves out only %s/examples/ and memory/briefs/', (layout, wiki) => {
    const agent = installed(layout, [
      `${wiki}/people/dana.md`,
      `${wiki}/examples/fake.md`,
      `${wiki}/clients/acme/examples/tone.md`,
      `${wiki}/clients/acme/examples/Personal/vault.md`,
      `${wiki}/clients/acme/briefs/rebrand.md`,
      'memory/briefs/2026-03-02.md',
      'memory/projects/briefs/plan.md',
    ])
    const own = [
      `${wiki}/clients/acme/briefs/rebrand.md`,
      `${wiki}/clients/acme/examples/tone.md`,
      `${wiki}/people/dana.md`,
    ]
    expect(inAgent(agent)).toEqual(own)
    expect(inAgent(agent, wiki)).toEqual(own)
    // a folder inside the wiki: its examples/ is the owner's, not the shipped one
    expect(inAgent(agent, `${wiki}/clients/acme`)).toEqual(own.slice(0, 2))
    // the whole agent folder
    expect(inAgent(agent, '.')).toEqual([...own, 'memory/projects/briefs/plan.md'].sort())
    // the same folders, asked for by another copy of the script
    const s = search(join(agent, wiki, 'clients/acme'))
    expect(s.stdout).toContain('2 note(s) matched')
  })

  it('keeps the same rule when wiki/ is a link to a folder kept somewhere else', () => {
    const vault = agentWith({
      'people/dana.md': 'Quintero\n',
      'examples/fake.md': 'Quintero\n',
      'clients/acme/examples/tone.md': 'Quintero\n',
      'personal/vault.md': 'Quintero\n',
    })
    const agent = installed(1, ['memory/log.md'])
    symlinkSync(vault, join(agent, 'wiki'))
    expect(inAgent(agent, 'wiki/')).toEqual(['wiki/clients/acme/examples/tone.md', 'wiki/people/dana.md'])
    expect(inAgent(agent, 'wiki/clients/acme')).toEqual(['wiki/clients/acme/examples/tone.md'])
  })

  it('leaves out wiki/Examples/ however it is capitalised, as recall.py does', () => {
    const agent = installed(1, [
      'wiki/people/dana.md',
      'wiki/Examples/fake.md',
      'wiki/people/Examples/tone.md',
      'wiki/wiki/examples/own.md',
    ])
    expect(inAgent(agent)).toEqual(['wiki/people/Examples/tone.md', 'wiki/people/dana.md', 'wiki/wiki/examples/own.md'])
  })
})
