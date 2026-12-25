import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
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
    [
      'a Railway relay host in a doc',
      'docs/x.md',
      `open https://${j('talos-', 'fern')}.up.${j('railway', '.app')} in Safari\n`,
    ],
    [
      'a Railway host with regex-escaped dots',
      'apps/relay/test/x.ts',
      `/${j('talos-', 'fern')}\\.up\\.${j('railway', '\\.app')}/\n`,
    ],
    ['a Railway host with encoded dots', 'docs/x.md', `?u=${j('talos-', 'fern')}%2Eup%2E${j('railway', '%2Eapp')}\n`],
    [
      'a Railway host with doubled backslashes',
      'apps/x/a.json',
      `"${j('zed-', 'fern')}\\\\.up\\\\.${j('railway', '\\\\.app')}"\n`,
    ],
    ['a Railway host with bracketed dots', 'docs/x.md', `${j('zed-', 'fern')}[.]up[.]${j('railway', '[.]app')}\n`],
    [
      'a Railway host ending in an example name',
      'docs/x.md',
      `https://${j('X', 'relay')}.up.${j('railway', '.app')}\n`,
    ],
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

  // THIRD_PARTY_NOTICES.md keeps upstream licence texts verbatim; two upstream copyright lines carry their author's address.
  // Only those exact addresses, only in that file, pass. Built at run time so this file holds nothing the scan would flag.
  it("lets the two upstream authors' addresses through in THIRD_PARTY_NOTICES.md and nothing else", () => {
    const clsx = j('luke.edwards05', '@', 'gmail.com')
    const idb = j('jaffathecake', '@', 'gmail.com')
    const ok = run({ 'THIRD_PARTY_NOTICES.md': `Copyright (c) Luke <${clsx}>\nCopyright (c) 2016, Jake <${idb}>\n` })
    expect(ok.code).toBe(0)
    const other = run({
      'THIRD_PARTY_NOTICES.md': `Copyright (c) Luke <${clsx}>\nmail ${j('jo.smith', '@', 'gmail.com')}\n`,
    })
    expect(other.code).toBe(1)
    expect(other.out).toContain('THIRD_PARTY_NOTICES.md:2')
    expect(other.out).not.toContain('THIRD_PARTY_NOTICES.md:1\n')
    const elsewhere = run({ 'docs/a.md': `by ${clsx}\n` })
    expect(elsewhere.code).toBe(1)
    expect(elsewhere.out).toContain('docs/a.md')
  })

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

  // A zone not on the list, in each kind of test path. Assembled at run time, like the samples above.
  const ZONES: Sample[] = [
    ['a test folder', 'apps/relay/test/push/q.ts', j('Australia', '/Perth')],
    ['a *.test.* file', 'apps/web/src/lib/zone.test.ts', j('America', '/Bogota')],
    ['a *.spec.* file', 'apps/web/e2e/quiet.spec.ts', j('America', '/Lima')],
    ['a Swift tests folder', 'apps/desktop/TalosTests/QuietTests.swift', j('Etc', '/GMT+3')],
    ['an Etc zone that only begins like an allowed one', 'apps/bridge/test/q.test.ts', j('Etc', '/GMT+50')],
    ['a contract test folder', 'apps/bridge/test-contract/q.contract.vitest.ts', j('Australia', '/Perth')],
    ['the e2e harness', 'e2e/harness/clock.ts', j('Australia', '/Perth')],
    ['the testkit', 'packages/testkit/src/clock.ts', j('Australia', '/Perth')],
    ['review fixtures', 'packages/testkit/review-fixtures/a.json', j('Australia', '/Perth')],
    ['a Python test', 'tools/test_quiet.py', j('Australia', '/Perth')],
    ['a legacy US link', 'apps/relay/test/q.ts', j('US', '/Hawaii')],
    ['a legacy Canada link', 'apps/relay/test/q.ts', j('Canada', '/Atlantic')],
    ['a legacy Mexico link', 'apps/relay/test/q.ts', j('Mexico', '/General')],
    ['a POSIX rule with daylight', 'apps/relay/test/q.ts', j('ACS', 'T-9:30', 'ACD', 'T')],
    ['a lowercase zone', 'apps/relay/test/q.ts', j('australia', '/perth')],
    ['a zone nested to end like an allowed one', 'apps/relay/test/q.ts', j('Asia', '/Europe/Paris')],
    ['a shell test named test-*', 'kit/scripts/test-x.sh', j('Australia', '/Perth')],
    ['a shell test named *-test', 'apps/desktop/scripts/clock-test.sh', j('Australia', '/Perth')],
    ['an e2e script', 'scripts/e2e-clock.sh', j('Australia', '/Perth')],
    ['a folder test-foo-bar', 'apps/relay/test-foo-bar/q.ts', j('Australia', '/Perth')],
    ['a folder test_helpers', 'apps/relay/test_helpers/q.ts', j('Australia', '/Perth')],
    ['a mocks folder', 'apps/web/src/__mocks__/clock.ts', j('Australia', '/Perth')],
    ['a snapshot', 'apps/web/src/x.test.ts.snap', j('Australia', '/Perth')],
    ['a Python *_test.py', 'tools/clock_test.py', j('Australia', '/Perth')],
    ['a conftest.py', 'tools/conftest.py', j('Australia', '/Perth')],
    ['a fixtures folder', 'apps/relay/fixtures/a.json', j('australia', '/perth')],
    ['a zoneinfo path', 'apps/relay/test/q.ts', j('/usr/share/zoneinfo/', 'Australia', '/Perth')],
    ['a posix/ zoneinfo path', 'apps/relay/test/q.ts', j('posix/', 'Australia', '/Perth')],
    ['upper case', 'apps/relay/test/q.ts', j('AUSTRALIA', '/PERTH')],
    ['a lowercase legacy link', 'apps/relay/test/q.ts', j('us', '/hawaii')],
    ['a lowercase Etc offset', 'apps/relay/test/q.ts', j('etc', '/gmt+3')],
    ['a JSON-escaped slash', 'apps/relay/test/q.json', j('Australia', '\\/Perth')],
    ['a Playwright config', 'apps/web/playwright.config.ts', j('Australia', '/Perth')],
    ['a POSIX rule with an offset', 'apps/relay/test/q.ts', j('AWS', 'T-8')],
    ['a standard-time abbreviation as a tz value', 'apps/relay/test/q.ts', j('SAS', 'T')],
    ['a daylight abbreviation as a tz value', 'apps/relay/test/q.ts', j('ACD', 'T')],
  ]

  // Zone abbreviations, by shape and only where a zone stands. Samples are from the far side of the world, made at run time.
  const awst = j('AWS', 'T')
  const acdt = j('ACD', 'T')
  const sast = j('SAS', 'T')
  const ABBREVIATIONS: [string, string][] = [
    ['after a clock time', `meet at 22:00 ${awst} sharp`],
    ['after an hour with am/pm', `starts 9am ${acdt}`],
    ['in parentheses after a time', `10:30 (${sast})`],
    ['a JS/TS object value', `{ timeZone: '${awst}' }`],
    ['a JSON value', `{ "timezone": "${acdt}" }`],
    ['a Swift label', `TimeZone(abbreviation: "${sast}")`],
    ['a Python keyword argument', `fmt(tz="${awst}")`],
    ['a snake_case key', `time_zone = '${acdt}'`],
    ['a shell variable', `TZ=${sast}-2 date`],
    ['a function call', `zone('${awst}')`],
    ['a POSIX rule as a TZ value', `TZ='${j('ACS', 'T-9:30', 'ACD', 'T')}' run`],
    ['a value with spaces lined up', `timezone:   "${j('HK', 'T')}"`],
    ['a backtick-quoted value', `zone: \`${j('SG', 'T')}\``],
    ['ZoneId.of', `ZoneId.of("${j('HK', 'T')}")`],
    ['a neutral abbreviation with an offset of its own', `TZ=${j('GM', 'T+9')}`],
    ['a UTC rule with an offset', `TZ=${j('UT', 'C+9')}`],
    ['vi.stubEnv', `vi.stubEnv('TZ', '${awst}')`],
    ['setenv', `setenv("TZ", "${acdt}", 1)`],
    ['escaped JSON', `"{\\"timeZone\\":\\"${sast}\\"}"`],
    ['a TZ value with a leading colon', `TZ=":${awst}"`],
    ['a comparison', `if (tz === '${acdt}') {}`],
    ['a command-line flag', `run --tz ${sast}`],
    ['a tab after the colon', `timeZone:\t'${awst}'`],
    ['Intl output with a narrow space', `10:30\u202fPM ${acdt}`],
    ['a compound camelCase key', `const userTimeZone = '${awst}'`],
    ['a compound snake_case key', `owner_tz: "${acdt}"`],
    ['an upper-case constant', `DEFAULT_TZ = '${sast}'`],
    ['an assertion on a tz value', `expect(tz).toBe('${awst}')`],
    ['a Swift TimeZone(identifier:)', `TimeZone(identifier: "${acdt}")`],
    ['a Swift abbreviation() comparison', `tz.abbreviation() == "${sast}"`],
    ['a Python ZoneInfo', `ZoneInfo("${awst}")`],
    ['a timezoneId option', `{ timezoneId: '${acdt}' }`],
    ['a clock time with fractions of a second', `10:30:00.123 ${sast}`],
  ]

  it('flags every shape of personal data, and every zone and zone abbreviation in a test, by its place and never its text', () => {
    const samples: Sample[] = [
      ...SHAPES,
      ...ZONES.map(([name, file, zone]): Sample => [`the zone in ${name}`, file, `const tz = '${zone}'`]),
      ...ABBREVIATIONS.map(
        ([name, line]): Sample => [`the abbreviation ${name}`, 'apps/relay/test/clock.test.ts', line],
      ),
    ]
    const r = scanTogether(samples)
    expect(r.code).toBe(1)
    expect(r.out).toContain('FAILED')
    expect(samples.filter((s) => !r.hit(s)).map(([name]) => name)).toEqual([])
    for (const v of [...ZONES.map((z) => z[2]), awst, acdt, sast, j('HK', 'T'), j('SG', 'T')])
      expect(r.out).not.toContain(v)
  })

  it('scans text files under assets/ and this test file (nothing is exempt but binaries, the lockfile and the rule files)', () => {
    const mail = `mail ${j('jo', '@', 'gmail.com')}\n`
    const r = run({
      'assets/brand/README.md': mail,
      'scripts/check-no-personal.test.ts': mail,
      'assets/mascot.png': mail,
    })
    expect(r.out).toContain('assets/brand/README.md:1')
    expect(r.out).toContain('scripts/check-no-personal.test.ts:1')
    expect(r.out).not.toContain('mascot.png')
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

  it('a malformed rule is reported by file name and line only, never by its text', () => {
    const r = runPrivate({}, '# c\nzq-private-value-55\t-\n')
    expect(r.code).toBe(2)
    expect(r.out).toContain('bad rule at personal-denylist.txt line 2')
    expect(r.out).not.toContain('zq-private-value-55')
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

  it('GIT_DIR in the environment (a hook in a linked worktree) does not steer the listing: CHECK_NO_GIT lists the folder itself', () => {
    const other = mkdtempSync(join(tmpdir(), 'cnp-g-'))
    gitInit(other)
    appendFileSync(join(other, '.git', 'info', 'exclude'), 'hidden-*.md\n')
    const root = folder({ 'hidden-n.md': 'zq-marker-41\n' }, LIST) // ignored by the other repository's rules
    for (const env of [{ GIT_DIR: join(other, '.git') }, { GIT_DIR: join(other, '.git'), CHECK_NO_GIT: '1' }])
      expect(scan(root, env).code, JSON.stringify(env)).toBe(1)
  })

  it('keeps the committed generic list free of owner-specific strings', () => {
    const text = readFileSync(generic, 'utf8').toLowerCase()
    const owner = [
      'trey' + 'nor',
      'safely' + 'you',
      'vir' + 'gil',
      'phoe' + 'nix',
      '20:' + '15',
      'job ' + 'hunt',
      'derr' + 'yck',
      'enterprise ' + 'it',
    ]
    for (const s of owner) expect(text.includes(s), s).toBe(false)
  })

  /** A folder of stand-in tools put first on the PATH. */
  const toolFirst = (name: string, body: string) => {
    const bin = mkdtempSync(join(tmpdir(), 'cnp-bin-'))
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return { PATH: `${bin}:${process.env.PATH}` }
  }

  it('a failed write of the file list is an error, never a quiet pass over a list that is empty', () => {
    // A mktemp whose file is a link to nowhere: writing the list fails, the way it does on a full disk.
    const env = toolFirst('mktemp', 'd="$(/usr/bin/mktemp -d)"; ln -s /nonexistent/dir/list "$d/list"; echo "$d/list"')
    const r = scan(folder({ 'a.md': 'fine\n' }, LIST), env)
    expect(r.out).not.toContain('ok (')
    expect(r.code).toBe(2)
    expect(r.out).toContain('file list')
  })

  it('a file that vanishes between the listing and the grep does not hide a real match in one that is still there', () => {
    // a grep that removes the victim, then runs the real one: the file was listed, and is gone when grep opens it
    const env = toolFirst('grep', `rm -f "$CNP_VICTIM"\nPATH="\${PATH#*:}"\nexec grep "$@"`)
    const root = folder({ 'a.md': 'zq-marker-41\n', 'gone.md': 'fine\n' }, LIST)
    const r = scan(root, { ...env, CNP_VICTIM: join(root, 'gone.md') })
    expect(r.code).toBe(1)
    expect(r.out).toContain('a.md')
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

    // Fail-closed: rules the byte rewrite can't hold faithfully are refused by line, never run half-right and never printed
    it.each([
      ['a non-ASCII bracket set', '# a comment\n.\t-\tzo[ëé] x\n', 'line 2 has a bracket set with non-ASCII letters'],
      ['text that is not valid UTF-8', latin1('# c\n.\ti\tcafé x\n'), 'line 2 is not valid UTF-8'],
      ['non-ASCII letters with \\b', '.\ti\t\\bzoë x\n', 'line 1 mixes non-ASCII letters'],
    ])('refuses a rule with %s', (_name, list, why) => {
      const r = runPrivate({ 'docs/e.md': 'zoë x\n' }, list, locale('en_US.UTF-8'))
      expect(r.code).toBe(2)
      expect(r.out).toContain(`personal-denylist.txt ${why}`)
      expect(r.out).not.toMatch(/zo[[ë]/)
    })

    // skip: APFS refuses such a name (check-ref-personal.test.ts has them from git, on every disk)
    it.skipIf(process.platform === 'darwin')('finds a value in a file whose name is Latin-1', () => {
      const root = folder({ 'docs/a.md': '', 'scripts/personal-denylist.txt': rules }, NO_GENERIC)
      writeFileSync(Buffer.concat([Buffer.from(`${root}/docs/caf`), latin1('é.md')]), 'Quillmoor Ventures\n')
      const r = scan(root)
      expect(r.code).toBe(1)
      expect(r.out).toContain('rule line 1] docs/caf')
    })

    it('refuses a rule whose byte form comes out empty (a perl that prints nothing)', () => {
      const r = runPrivate({ 'docs/h.md': 'ZOË VENTURES\n' }, rules, toolFirst('perl', 'cat >/dev/null'))
      expect(r.code).toBe(2)
      expect(r.out).toMatch(/personal-denylist\.txt line \d+: its byte form came out empty; nothing is known clean/)
    })
  })
})
