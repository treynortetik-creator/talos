// The path-rule matcher the planner reads a carried fence with (and the permission tests judge it with): a model of Claude Code's
// gitignore-style matching of a `//abs` rule, `~` and globs included.
import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ruleNames } from '../../src/supervisor/path-rule.ts'

const HOME = '/home/alex'

describe('ruleNames', () => {
  it('a rule names its folder, everything under it, and the exact file', () => {
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent')).toBe(true)
    expect(ruleNames('//home/alex/agent', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/trip.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent-notes/x.md')).toBe(false)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/other/x.md')).toBe(false)
  })
  it('`<dir>/*` names what is under the dir and neither the dir nor its slash', () => {
    expect(ruleNames('//home/alex/agent/threads/*', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/*', '/home/alex/agent/threads/x/y.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/*', '/home/alex/agent/threads')).toBe(false)
  })
  it('globs: * stays inside a name, ** crosses folders, ? is one character', () => {
    expect(ruleNames('//home/alex/agent/threads/*.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/*.md', '/home/alex/agent/threads/trip.state.txt')).toBe(false)
    expect(ruleNames('//home/alex/agent/**/*.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**/*.state.md', '/home/alex/agent/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/*.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(false)
    expect(ruleNames('//home/alex/agent/threads/tri?.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/threads/tr?.state.md', '/home/alex/agent/threads/trip.state.md')).toBe(false)
  })
  it('a ~ rule needs the home it is expanded against; without one it names nothing', () => {
    expect(ruleNames('~/agent/**', '/home/alex/agent/threads/trip.state.md', HOME)).toBe(true)
    expect(ruleNames('~/agent/**', '/home/alex/other/x.md', HOME)).toBe(false)
    expect(ruleNames('~/agent/**', '/home/alex/agent/threads/trip.state.md')).toBe(false)
  })
  it('letter case is ignored and the path is normalised; a rule that is not absolute names nothing', () => {
    expect(ruleNames('//Home/Alex/Agent/**', '/home/alex/agent/x.md')).toBe(true)
    expect(ruleNames('//home/alex/agent/**', '/home/alex/agent/threads/../x.md')).toBe(true)
    expect(ruleNames('agent/**', '/home/alex/agent/x.md')).toBe(false)
    expect(ruleNames('/agent/**', '/home/alex/agent/x.md')).toBe(false)
  })
  it('regex characters in a rule are literal', () => {
    expect(ruleNames('//home/alex/a+b(1)/**', '/home/alex/a+b(1)/x.md')).toBe(true)
    expect(ruleNames('//home/alex/a+b(1)/**', '/home/alex/aab(1)/x.md')).toBe(false)
  })
})

describe('gitignore forms the first matcher answered "not denied" to (written by hand: an oracle that cannot agree with a bug)', () => {
  // [rule pattern, path, home, named]
  const table: Array<[string, string, string | undefined, boolean]> = [
    // a trailing slash: a folder rule; the folder, what is under it, and the path tried with its slash
    ['~/agent/', '/home/alex/agent/threads/trip.state.md', HOME, true],
    ['~/agent/', '/home/alex/agent', HOME, true],
    ['~/agent/', '/home/alex/agent/', HOME, true],
    ['~/agent/', '/home/alex/agent-notes/x.md', HOME, false],
    ['//home/alex/agent/', '/home/alex/agent/threads/trip.state.md', undefined, true],
    ['//home/alex/agent/', '/home/alex/agent', undefined, true],
    // a carried project rule `.talos-threads/`, once made absolute (`//<folder>/**/.talos-threads/`)
    ['//home/alex/lead/**/.talos-threads/', '/home/alex/lead/.talos-threads/trip.state.md', undefined, true],
    ['//home/alex/lead/**/.talos-threads/', '/home/alex/lead/sub/.talos-threads/trip.state.md', undefined, true],
    ['//home/alex/lead/**/.talos-threads/', '/home/alex/lead/BOARD.md', undefined, false],
    // the whole disk
    ['//**', '/home/alex/agent/x.md', undefined, true],
    ['//**', '/', undefined, true],
    // character classes
    ['//home/alex/[a]gent/**', '/home/alex/agent/x.md', undefined, true],
    ['//home/alex/agent/threads/[a-z]rip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, true],
    // `!` and `^` are members of a class, not "not" (see the Claude Code table below)
    ['//home/alex/agent/threads/[!t]rip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, true],
    ['//home/alex/agent/threads/[^t]rip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, true],
    ['//home/alex/agent/threads/[!x]rip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, false],
    ['//home/alex/agent/threads/[^x]rip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, false],
    ['//home/alex/agent/threads/[xy]rip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, false],
    ['//home/alex/agent/th[', '/home/alex/agent/th[', undefined, true],
    // backslash escapes: the next character is itself
    ['//home/alex/agent/threads/\\*.md', '/home/alex/agent/threads/*.md', undefined, true],
    ['//home/alex/agent/threads/\\*.md', '/home/alex/agent/threads/trip.md', undefined, false],
    ['//home/alex/\\agent/**', '/home/alex/agent/x.md', undefined, true],
    // doubled slashes and `..` segments in the rule
    ['//home//alex/agent/**', '/home/alex/agent/x.md', undefined, true],
    ['//home/alex/other/../agent/**', '/home/alex/agent/x.md', undefined, true],
    ['//home/alex/agent/../other/**', '/home/alex/agent/x.md', undefined, false],
    ['~/other/../agent/**', '/home/alex/agent/x.md', HOME, true],
    // a name with no slash in the middle of a rule path: an exact name
    ['//home/alex/agent/threads/trip.state.md', '/home/alex/agent/threads/trip.state.md', undefined, true],
    ['//home/alex/agent/threads/trip.state.md', '/home/alex/agent/threads/trip.state.mdx', undefined, false],
  ]
  for (const [pattern, path, home, named] of table)
    it(`${pattern}  ${named ? 'names' : 'does not name'}  ${path}`, () => {
      expect(ruleNames(pattern, path, home)).toBe(named)
    })
})

// What Claude Code 2.1.354 and 2.1.355 did (the same in both) with a Read and an Edit deny rule of each form, run against real files:
// `!` and `^` are ordinary members of a class, where git reads them as "not". [class, names it denied, names it left editable]
describe('a class is read as Claude Code 2.1.354 reads it, not as git does', () => {
  const table: Array<[string, string[], string[]]> = [
    ['[!a]', ['a', '!', 'A'], ['b', '^', '-']],
    ['[^a]', ['a', '^', 'A'], ['b', '!', '-']],
    ['[!A]', ['a'], ['b']],
    ['[!a-c]', ['a', 'b', '!'], ['d', '-']],
    ['[^a-c]', ['a', 'b', '^'], ['d', '-']],
    ['[a!]', ['a', '!'], ['b']],
    ['[a^]', ['a', '^'], ['b']],
    ['[!!]', ['!'], ['a']],
    ['[^^]', ['^'], ['a']],
    ['[!^a]', ['!', '^', 'a'], ['b']],
    ['[^!a]', ['!', '^', 'a'], ['b']],
    ['[\\!a]', ['!', 'a'], ['b']],
    ['[\\^a]', ['^', 'a'], ['b']],
    // the first `]` closes the class, also right after `[`, `!` or `^`
    ['[!]', ['!'], ['a', '[!]']],
    ['[^]', ['^'], ['a', '[^]']],
    ['[!]a]', ['!a]'], ['!', 'a', ']', 'b']],
    ['[^]a]', ['^a]'], ['^', 'a', ']', 'b', 'ba]']],
    ['[]a]', [], ['a', ']', 'b']],
    // an escaped `]` never closes it: the rule names nothing
    ['[!\\]a]', [], ['!', 'a', ']', 'b', '!a]']],
    ['[^\\]a]', [], ['^', 'a', ']', 'b', '^a]']],
    // `!` and `^` can begin a range; a range that runs backwards has no members (and is not an error)
    ['[!-a]', ['!', '-', '5', 'A', 'a', 'b'], ['|']],
    ['[^-a]', ['^', '_', 'a'], ['b', '-', '!']],
    ['[^-A]', [], ['^', '-', 'A', 'a']],
    ['[!-]', ['!', '-'], ['a']],
    ['[^-]', ['^', '-'], ['a']],
    ['[!z-a]', ['!'], ['z', 'a', 'b', '-']],
    ['[^z-a]', ['^'], ['z', 'a', 'b', '-']],
    ['[z-ab]', ['b'], ['z', 'a', '-']],
  ]
  for (const [cls, denied, editable] of table)
    it(`${cls} names ${denied.join(' ') || 'nothing'} and not ${editable.join(' ')}`, () => {
      const named = (n: string) => ruleNames(`//w/${cls}x.md`, `/w/${n}x.md`)
      expect(denied.filter((n) => !named(n))).toEqual([])
      expect(editable.filter(named)).toEqual([])
    })
  it('the same in a folder name', () => {
    for (const [d, named] of [
      ['a', true],
      ['!', true],
      ['b', false],
    ] as const)
      expect(ruleNames('//w/[!a]dir/**', `/w/${d}dir/f.md`), d).toBe(named)
  })
})

// git reads `[!a]` as "not a" and Claude Code does not, so no such class is compared here (the table above has them)
describe('the matcher agrees with git (the gitignore reference) on the forms git has', () => {
  const git = spawnSync('git', ['--version'])
  // skip: the cross-check needs the git program, which a box without it does not have
  const run = git.status === 0 ? it : it.skip
  run('anchored patterns, classes, escapes, trailing slashes and ** inside a pattern', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'talos-path-rule-git-')))
    try {
      spawnSync('git', ['init', '-q'], { cwd: repo })
      // git on a case-folding disk sets core.ignorecase, and then a capital inside a class never matches; pin it off
      spawnSync('git', ['config', 'core.ignorecase', 'false'], { cwd: repo })
      for (const f of [
        'agent/threads/trip.state.md',
        'agent/x.md',
        'agent-notes/y.md',
        'lead/.talos-threads/trip.state.md',
        'lead/BOARD.md',
        'lead/sub/deep/z.md',
      ]) {
        mkdirSync(join(repo, dirname(f)), { recursive: true })
        writeFileSync(join(repo, f), 'x')
      }
      const cases = [
        '/agent/',
        '/ag[e]nt/',
        '/agent/threads/[a-z]rip.state.md',
        '/agent/threads/tri?.state.md',
        '/agent/threads/*.md',
        '/agent/*.md',
        '/agent/**/trip.state.md',
        '/lead/**/.talos-threads/',
        '/lead/**/z.md',
        '/lead/sub/',
        '/agent\\-notes/',
        '/agent-notes/',
        '/lead/BOARD.md',
        '/lead/[B]OARD.md',
        '/lead/\\BOARD.md',
      ]
      const paths = [
        'agent/threads/trip.state.md',
        'agent/x.md',
        'agent-notes/y.md',
        'lead/.talos-threads/trip.state.md',
        'lead/BOARD.md',
        'lead/sub/deep/z.md',
      ]
      for (const rule of cases)
        for (const rel of paths) {
          writeFileSync(join(repo, '.gitignore'), `${rule}\n`)
          const ignored = spawnSync('git', ['check-ignore', '--no-index', '-q', rel], { cwd: repo }).status === 0
          expect(ruleNames(`/${repo}${rule}`, join(repo, rel)), `${rule}  ${rel}`).toBe(ignored)
        }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
