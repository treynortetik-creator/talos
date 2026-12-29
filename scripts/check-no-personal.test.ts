import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'check-no-personal.sh')
const generic = join(here, 'denylist.generic.txt')

/** A folder with the scan's two public files (or `generic` as its rule list) and `files` in it. */
function folder(files: Record<string, string | Buffer>, rules = readFileSync(generic, 'utf8')) {
  const root = mkdtempSync(join(tmpdir(), 'cnp-'))
  // the script reads its rule files from its own directory
  for (const [p, content] of Object.entries({
    'scripts/check-no-personal.sh': readFileSync(script),
    'scripts/denylist.generic.txt': rules,
    ...files,
  })) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), content)
  }
  return root
}

function scan(root: string, env: Record<string, string | undefined> = {}) {
  const r = spawnSync('bash', [join(root, 'scripts', 'check-no-personal.sh'), root], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

const run = (files: Record<string, string | Buffer>, rules?: string) => scan(folder(files, rules))
/** The same with a private list, and a public one of a single rule that hits nothing: the committed list's 15 rules cost most of a scan. */
const NO_GENERIC = '.\t-\tzq-nothing-holds-this\n'
const runPrivate = (files: Record<string, string | Buffer>, list: string | Buffer, env = {}) =>
  scan(folder({ ...files, 'scripts/personal-denylist.txt': list }, NO_GENERIC), env)
const gitInit = (root: string) => execFileSync('git', ['init', '-q'], { cwd: root })

type Sample = readonly [name: string, file: string, text: string]
/** One scan over every sample, each on a line of its own in the file it names; `hit` says whether that line was reported. */
function scanTogether(samples: readonly Sample[]) {
  const files: Record<string, string> = {}
  const where = new Map<Sample, string>()
  for (const s of samples) {
    const have = files[s[1]] ?? ''
    where.set(s, `${s[1]}:${have.split('\n').length}`)
    files[s[1]] = `${have}${s[2].replace(/\n$/, '')}\n`
  }
  const r = run(files)
  const reported = new Set(r.out.split('\n').map((l) => l.replace(/^\[[^\]]+\] /, '')))
  return { ...r, hit: (s: Sample) => reported.has(where.get(s) as string) }
}

describe('check-no-personal.sh', () => {
  it('passes on generic content', () => {
    const r = run({
      'a.md': 'Contact alex@example.com or owner@example.org. Timezone UTC. Alex Example.\n',
      'examples/c.json': '{"timezone":"Europe/Berlin"}\n',
      'src/x.ts': 'const v = "pnpm@10.33.0"\n',
    })
    expect(r.out).toContain('ok')
    expect(r.code).toBe(0)
  })

  // Violation samples are assembled at run time so this file itself contains nothing the scan would flag.
  const j = (...parts: string[]) => parts.join('')
  const SHAPES: Sample[] = [
    ['a Nyx address', 'apps/nyx/test/a.ts', j('person', '@', 'demo.test')],
    ['a Nyx phone number', 'apps/nyx/data/list.txt', ['555', '555', '0101'].join('-')],
    ['a Nyx zone', 'apps/nyx/test/a.ts', j('America', '/Denver')],
    ['a vault path', 'apps/nyx/docs/import.md', j('~/Documents/', 'Obsidian Vault/', 'Notes.md')],
    ['a wiki link in fixture data', 'apps/nyx/test/fixtures/a.md', j('[', '[Example page|label]', ']')],
    ['a wiki link in a fixture module', 'apps/nyx/web/test/mock/fixtures.ts', j('[', '[Sample]', ']')],
    ['a vault metadata file', 'apps/nyx/data/.obsidian/workspace.json', '{}'],
    ['a dated journal heading', 'apps/nyx/test/fixtures/a.md', '# Daily note — 2031-03-04'],
    ['a real-looking email', 'a.md', `mail me at ${j('jo.smith', '@', 'gmail.com')}\n`],
    ['a phone number', 'a.md', `call ${['555', '555', '0100'].join('-')} now\n`],
    ['a home path', 'a.md', `see ${j('/Users', '/jsmith')}/project\n`],
    ['a Linux home path', 'a.md', `see ${j('/home', '/jsmith')}/project\n`],
    [
      'a real-looking Railway relay host',
      'apps/windows/tests/x.ps1',
      `'https://${j('relay-production-', 'abcd1234')}.up.${j('railway', '.app')}'\n`,
    ],
    ['a Railway host with encoded dots', 'docs/x.md', `?u=${j('talos-', 'fern')}%2Eup%2E${j('railway', '%2Eapp')}\n`],
    ['a chat id', 'src/a.ts', `const ${j('chat', '_id')} = ${j('12345', '67890')}\n`],
    ['a non-allowed IANA zone in examples', 'examples/c.json', `{"timezone":"${j('America', '/Los_Angeles')}"}\n`],
    ['a non-allowed IANA zone in fixtures', 'packages/protocol/fixtures/c.json', `{"tz":"${j('Asia', '/Tokyo')}"}\n`],
    ['a Talos message id in docs', 'docs/a.md', `see ${j('m', '_01', 'J8Q2ZK4V7XW3N5P6R9T0YB1CDE')} for details\n`],
    [
      'gendered owner pronouns in UI copy',
      'apps/web/src/copy.ts',
      `const s = 'Ask the owner if ${j('h', 'e')} wants this'\n`,
    ],
  ]

  it('names the file, line and rule of a hit and never prints the matched text', () => {
    const secret = 'Zorp' + 'Industries'
    const r = runPrivate({ 'src/a.ts': `// ok\nconst v = '${secret}'\n` }, `.*\t-\t${secret}\n`)
    expect(r.code).toBe(1)
    expect(runPrivate({ 'src/a.ts': 'clean\n' }, `.*\t-\t${secret}\n`).code).toBe(0) // and the list file itself is not a hit
    expect(r.out).toContain('src/a.ts:2')
    expect(r.out).toContain('personal-denylist.txt rule line 1')
    expect(r.out).not.toContain(secret)
    const e = run({ 'a.md': `mail ${'jsmith'}@${'corp'}.io\n` })
    expect(e.out).toContain('a.md:1')
    expect(e.out).toContain('denylist.generic.txt rule line')
    expect(e.out).not.toContain('jsmith')
  })

  it('reports personal data and time zones by location without printing their values', () => {
    const zone = j('Australia', '/Perth')
    const abbr = j('ACD', 'T')
    const samples: Sample[] = [
      ...SHAPES,
      ['time zone', 'apps/relay/test/push/q.ts', `const tz = '${zone}'`],
      ['abbreviation', 'apps/relay/test/clock.test.ts', `starts 9am ${abbr}`],
    ]
    const r = scanTogether(samples)
    expect(r.code).toBe(1)
    expect(r.out).toContain('FAILED')
    expect(samples.filter((s) => !r.hit(s)).map(([name]) => name)).toEqual([])
    for (const v of [zone, abbr]) expect(r.out).not.toContain(v)
  })

  // a dependency link into one machine's home folder (what a worktree's borrowed node_modules looks like), built at run time
  it('flags a link to an absolute path or out of the repository, in a git checkout too, and passes one that stays inside', () => {
    const machinePath = ['', 'home', 'example', 'Talos', 'app', 'node_modules'].join('/')
    for (const useGit of [false, true]) {
      const root = folder({ 'b/file.md': 'fine\n', 'a/b/x': '', 'c/d/x': '', 'apps/x/y': '' }, NO_GENERIC)
      symlinkSync('../b/file.md', join(root, 'a/link'))
      symlinkSync('../..', join(root, 'c/d/up'))
      if (useGit) gitInit(root)
      expect(scan(root).code, `git=${useGit}`).toBe(0)
      symlinkSync(machinePath, join(root, 'apps/x/node_modules'))
      symlinkSync('../../../elsewhere', join(root, 'a/b/link'))
      if (useGit) execFileSync('git', ['add', '-f', '-A'], { cwd: root }) // the link git stores is its target text
      const r = scan(root)
      expect(r.code, `git=${useGit}`).toBe(1)
      expect(r.out).toContain('[symlink] apps/x/node_modules: its target is an absolute path')
      expect(r.out).toContain('[symlink] a/b/link: its target leads out of the repository')
      expect(r.out).not.toContain(machinePath)
      expect(r.out).not.toContain('a/link:')
    }
  })

  const LIST = '.\t-\tzq-marker-41\n' // a public list with one made-up value, for the tests of how files are found

  it('CHECK_EXTRA_RULES adds a rule file kept elsewhere (the worktree case); a named file that is missing is an error', () => {
    const root = folder({ 'a.md': 'zq-extra-marker-41\n', 'elsewhere.txt': '.*\t-\tzq-extra-marker-41\n' }, NO_GENERIC)
    expect(scan(root).code).toBe(0) // the public rules alone do not know the marker
    const hit = scan(root, { CHECK_EXTRA_RULES: join(root, 'elsewhere.txt') })
    expect(hit.code).toBe(1)
    expect(hit.out).toContain('elsewhere.txt rule line 1')
    expect(hit.out).not.toContain('zq-extra-marker-41')
    const missing = scan(root, { CHECK_EXTRA_RULES: join(root, 'nope.txt') })
    expect(missing.code).toBe(2)
    expect(missing.out).toContain('does not exist')
  })

  it('scans tracked and untracked files whose names git would quote: non-ASCII, a double quote, a tab, a space', () => {
    const names = ['café notes.md', 'say "hi".md', 'tab\there.md', 'plain name.md']
    for (const useGit of [true, false]) {
      const root = folder(Object.fromEntries(names.map((n) => [n, 'zq-marker-41\n'])), LIST)
      if (useGit) {
        gitInit(root)
        execFileSync('git', ['add', '--', ...names.slice(0, 3)], { cwd: root }) // the last one stays untracked
      }
      const r = scan(root)
      expect(r.code, `git=${useGit}`).toBe(1)
      for (const n of names) expect(r.out, `${JSON.stringify(n)} in git=${useGit}`).toContain(`${n}:1`)
      for (const n of names) writeFileSync(join(root, n), 'fine\n')
      expect(scan(root).out).toContain(`ok (${names.length + 1} files`) // every name, plus the script; the rule list is not scanned
    }
  })

  it('a listing that fails is an error (exit 2) and says nothing was checked, never a quiet ok', () => {
    const g = folder({ 'a.md': 'zq-marker-41\n' }, LIST)
    gitInit(g)
    writeFileSync(join(g, '.git', 'index'), 'not an index') // git ls-files cannot read it
    const r1 = scan(g)
    expect(r1.code).toBe(2)
    expect(r1.out).toContain('nothing was checked')
    const f = folder({ 'a.md': 'zq-marker-41\n', 'locked/x': '' }, LIST)
    chmodSync(join(f, 'locked'), 0o000) // find cannot read it
    try {
      const r2 = scan(f)
      expect(r2.code).toBe(2)
      expect(r2.out).toContain('nothing was checked')
    } finally {
      chmodSync(join(f, 'locked'), 0o755)
    }
  })

  // Bytes, not characters: under a UTF-8 locale grep passes over a line holding a byte that is not UTF-8, so a Latin-1 line with
  // a value used to read as clean. The scan now matches bytes in the C locale for every caller, and rewrites each rule into bytes
  // (non-ASCII letters folded as byte alternations, "." as one whole character), so the result is the same in every locale.
  // The values here are made up.
  describe('bytes', () => {
    const rules =
      '.\ti\tquillmoor[ -]ventures\n.\ti\tzoë ventures\n.\ti\tzo. bridges\n.\t-\tnorth[^ ]wind\n^apps/nyx/\t-\tseven blue tiles\n'
    const latin1 = (text: string) => Buffer.from(text, 'latin1')
    const locale = (LANG: string) => ({ LANG, LC_ALL: undefined, LC_CTYPE: undefined })

    it.each(['C', 'en_US.UTF-8'])(
      'under LANG=%s: finds a value on a Latin-1 line, folds non-ASCII letters, and "." or a negated set takes a whole one',
      (lang) => {
        const files = {
          'docs/a.md': latin1('one\ncafé Quillmoor Ventures\n'),
          'docs/b.md': 'x\nZOË VENTURES\n',
          'docs/d.md': 'x\nzoë bridges\nZOË BRIDGES\n',
          'docs/n.md': 'northéwind\n',
          'docs/other.md': 'seven blue tiles\n', // a rule for one folder: a private note excerpt in a Nyx seed is a hit, here it is not
          'apps/nyx/scripts/seed.ts': 'const body = "seven blue tiles"\n',
        }
        const lib = mkdtempSync(join(tmpdir(), 'cnp-lib-'))
        // a module that, if loaded, ends the rewrite before it prints anything: the caller's perl settings must not reach it
        writeFileSync(join(lib, 'Quiet.pm'), 'package Quiet; sub import { exit 0 } 1;\n')
        for (const perl of [{}, { PERL5OPT: '-MQuiet', PERL5LIB: lib, PERL_UNICODE: 'SDA' }]) {
          const r = runPrivate(files, rules, { ...locale(lang), ...perl })
          expect(r.code).toBe(1)
          expect(r.out.match(/rule line \d\] \S+/g)?.sort()).toEqual([
            'rule line 1] docs/a.md:2',
            'rule line 2] docs/b.md:2',
            'rule line 3] docs/d.md:2',
            'rule line 3] docs/d.md:3',
            'rule line 4] docs/n.md:1',
            'rule line 5] apps/nyx/scripts/seed.ts:1',
          ])
          expect(r.out.toLowerCase()).not.toContain('quillmoor')
        }
      },
    )
  })
})
