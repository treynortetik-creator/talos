// CHANGELOG.md merges as a union (.gitattributes): two landings that each add an entry at the top no longer conflict when
// gate-push rebases one onto the other. Each such conflict cost a full re-gate (8 landings bounced on 2026-11-15).
// gate-reads: .gitattributes biome.json
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Owner',
  GIT_AUTHOR_EMAIL: 'owner@example.com',
  GIT_COMMITTER_NAME: 'Owner',
  GIT_COMMITTER_EMAIL: 'owner@example.com',
}
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}
const entry = (title: string) => `## ${title}\n\n- ${title} changed.\n\n`

describe('CHANGELOG.md and docs/FOLLOWUPS.md merge as a union', () => {
  it('two entries added at the top on both sides rebase cleanly, both kept whole', () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-changelog-union-'))
    dirs.push(d)
    git(d, 'init', '-q', '-b', 'main')
    copyFileSync(join(repoRoot, '.gitattributes'), join(d, '.gitattributes'))
    const head = '# Changelog\n\n'
    writeFileSync(join(d, 'CHANGELOG.md'), `${head}${entry('Older')}`)
    git(d, 'add', '-A')
    git(d, 'commit', '-qm', 'base')
    git(d, 'checkout', '-qb', 'mine')
    writeFileSync(join(d, 'CHANGELOG.md'), `${head}${entry('Mine')}${entry('Older')}`)
    git(d, 'commit', '-qam', 'mine')
    git(d, 'checkout', '-q', 'main')
    writeFileSync(join(d, 'CHANGELOG.md'), `${head}${entry('Theirs')}${entry('Older')}`)
    git(d, 'commit', '-qam', 'theirs')
    git(d, 'checkout', '-q', 'mine')
    const r = git(d, 'rebase', 'main')
    expect(r.status, r.out).toBe(0)
    const text = readFileSync(join(d, 'CHANGELOG.md'), 'utf8')
    // main's entry first, then the rebased one, then the old; a union can drop the blank line between two new entries (both
    // sides end in the same blank line), which a heading doesn't need
    const at = (s: string) => text.indexOf(s)
    for (const t of ['Theirs', 'Mine', 'Older']) {
      expect(text).toContain(`## ${t}\n\n- ${t} changed.\n`)
    }
    expect(at('## Theirs')).toBeLessThan(at('## Mine'))
    expect(at('## Mine')).toBeLessThan(at('## Older'))
    expect(text.startsWith(head)).toBe(true)
    expect(text).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m)
    // the gate's lint (biome check over the tree) must take the union's output as it is
    copyFileSync(join(repoRoot, 'biome.json'), join(d, 'biome.json'))
    const lint = spawnSync(join(repoRoot, 'node_modules/.bin/biome'), ['check', 'CHANGELOG.md'], {
      cwd: d,
      encoding: 'utf8',
    })
    expect(lint.status, `${lint.stdout}${lint.stderr}`).toBe(0)
  })

  it('two rows appended at the end of docs/FOLLOWUPS.md on both sides rebase cleanly, both kept whole', () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-followups-union-'))
    dirs.push(d)
    git(d, 'init', '-q', '-b', 'main')
    copyFileSync(join(repoRoot, '.gitattributes'), join(d, '.gitattributes'))
    mkdirSync(join(d, 'docs'))
    const head = '# Follow-ups\n\n| From | Item |\n| ---- | ---- |\n'
    const row = (title: string) => `| ${title} | ${title} changed |\n`
    writeFileSync(join(d, 'docs/FOLLOWUPS.md'), `${head}${row('Older')}`)
    git(d, 'add', '-A')
    git(d, 'commit', '-qm', 'base')
    git(d, 'checkout', '-qb', 'mine')
    writeFileSync(join(d, 'docs/FOLLOWUPS.md'), `${head}${row('Older')}${row('Mine')}`)
    git(d, 'commit', '-qam', 'mine')
    git(d, 'checkout', '-q', 'main')
    writeFileSync(join(d, 'docs/FOLLOWUPS.md'), `${head}${row('Older')}${row('Theirs')}`)
    git(d, 'commit', '-qam', 'theirs')
    git(d, 'checkout', '-q', 'mine')
    const r = git(d, 'rebase', 'main')
    expect(r.status, r.out).toBe(0)
    const text = readFileSync(join(d, 'docs/FOLLOWUPS.md'), 'utf8')
    const at = (s: string) => text.indexOf(s)
    for (const t of ['Older', 'Theirs', 'Mine']) expect(text).toContain(row(t))
    expect(at(row('Older'))).toBeLessThan(at(row('Theirs')))
    expect(at(row('Theirs'))).toBeLessThan(at(row('Mine')))
    expect(text.startsWith(head)).toBe(true)
    expect(text).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m)
  })

  it('a row wider than its table on one side, one on the other: the union keeps each once and the lint takes it as written', () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-followups-wide-'))
    dirs.push(d)
    git(d, 'init', '-q', '-b', 'main')
    copyFileSync(join(repoRoot, '.gitattributes'), join(d, '.gitattributes'))
    copyFileSync(join(repoRoot, 'biome.json'), join(d, 'biome.json'))
    mkdirSync(join(d, 'docs'))
    const head = '# Follow-ups\n\n| From | Item |\n| ---- | ---- |\n'
    const row = (title: string, item = `${title} changed`) => `| ${title} | ${item} |\n`
    const wide = row('Wide', 'a row much wider than every row above it, which a formatter would pad the whole table to')
    writeFileSync(join(d, 'docs/FOLLOWUPS.md'), `${head}${row('Older')}`)
    git(d, 'add', '-A')
    git(d, 'commit', '-qm', 'base')
    git(d, 'checkout', '-qb', 'mine')
    writeFileSync(join(d, 'docs/FOLLOWUPS.md'), `${head}${row('Older')}${row('Mine')}`)
    git(d, 'commit', '-qam', 'mine')
    git(d, 'checkout', '-q', 'main')
    writeFileSync(join(d, 'docs/FOLLOWUPS.md'), `${head}${row('Older')}${wide}`)
    git(d, 'commit', '-qam', 'theirs')
    git(d, 'checkout', '-q', 'mine')
    const r = git(d, 'rebase', 'main')
    expect(r.status, r.out).toBe(0)
    const text = readFileSync(join(d, 'docs/FOLLOWUPS.md'), 'utf8')
    expect(text).toBe(`${head}${row('Older')}${wide}${row('Mine')}`)
    // the gate's lint must not want the table padded, or every wide row would rewrite the whole table and the next union
    // would keep both alignments
    const lint = spawnSync(join(repoRoot, 'node_modules/.bin/biome'), ['check', 'docs/FOLLOWUPS.md'], {
      cwd: d,
      encoding: 'utf8',
    })
    expect(lint.status, `${lint.stdout}${lint.stderr}`).toBe(0)
  })

  it('only CHANGELOG.md and docs/FOLLOWUPS.md are unions: any other file still conflicts', () => {
    const attrs = readFileSync(join(repoRoot, '.gitattributes'), 'utf8')
    expect(attrs).toMatch(/^CHANGELOG\.md merge=union$/m)
    expect(attrs).toMatch(/^docs\/FOLLOWUPS\.md merge=union$/m)
    expect(attrs.match(/merge=union/g)).toHaveLength(2)
  })
})
