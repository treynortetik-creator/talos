// gate-reads: scripts/check-token-shapes.sh scripts/token-shapes-allow.txt
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'check-token-shapes.sh')
const allowFile = join(here, 'token-shapes-allow.txt')

// Every sample is joined here at run time, so this file holds no provider token shape of its own.
const t = (...parts: string[]) => parts.join('')
const rep = (c: string, n: number) => c.repeat(n)

const shapes: Record<string, string> = {
  'slack bot': t('xox', 'b-', '1234567890', '-abcdef'),
  'slack user': t('xox', 'p-', '1234567890', '-abcdef'),
  'slack app': t('xa', 'pp-', '1-A0123456789-1234567890-', 'abcdef0123'),
  'slack webhook': t('hooks.slack.', 'com/services/', 'T00000000/B00000000/', 'abcdefghijkl'),
  'github classic': t('gh', 'p_', rep('a', 36)),
  'github fine-grained': t('github', '_pat_', rep('A', 30)),
  gitlab: t('gl', 'pat-', 'abcdefghij0123456789'),
  'aws akia': t('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  'aws asia': t('AS', 'IA', 'ABCDEFGHIJKLMNOP'),
  google: t('AI', 'za', rep('A', 35)),
  'stripe live': t('sk', '_live_', 'a1B2c3D4e5F6'),
  'stripe restricted': t('rk', '_live_', 'a1B2c3D4e5F6'),
  'stripe test': t('sk', '_test_', 'a1B2c3D4e5F6'),
  openai: t('s', 'k-', rep('a', 40)),
  'openai project': t('s', 'k-', 'proj-', rep('A', 30)),
  anthropic: t('s', 'k-', 'ant-', 'api03-', rep('b', 20)),
  npm: t('np', 'm_', rep('a', 36)),
  'pem rsa': t('-----BEGIN ', 'RSA PRIV', 'ATE KEY-----'),
  'pem plain': t('-----BEGIN ', 'PRIV', 'ATE KEY-----'),
  'twilio sid': t('A', 'C', rep('0123456789abcdef', 2)),
  'twilio key': t('S', 'K', rep('0123456789abcdef', 2)),
  sendgrid: t('S', 'G.', rep('a', 22), '.', rep('b', 43)),
  mailgun: t('ke', 'y-', rep('0123456789abcdef', 2)),
  discord: t('M', rep('a', 23), '.', 'abcdef', '.', rep('b', 27)),
  jwt: t('ey', 'Jhbgcioijiuzi1nij9', '.', 'ey', 'Jzdwiioixmjm0nta2nzg5', '.', 'abc_def-ghi'),
}

// Ordinary text that sits close to a shape but is not one.
const ordinary = [
  'const label = "risk-assessment-for-the-quarterly-planning"',
  'the task-force-for-all-of-the-things is meeting',
  'ghp_short and AKIA1234 and AIza short',
  'run npm_install then eyJ alone',
  'a key-value-store-of-things and SG.short and xoxb alone',
  'sk-short and sk_live_ and glpat-',
  'const re = /xox[abposr]-[0-9A-Za-z-]+/',
]

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  // `git commit` otherwise starts a detached `git maintenance run --auto` that outlives it and may write into .git while
  // afterEach removes the repo (ENOTEMPTY under load). Switch it off for every git call here.
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'gc.auto',
  GIT_CONFIG_VALUE_1: '0',
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()

function repo(files: Record<string, string | Buffer>) {
  const root = mkdtempSync(join(tmpdir(), 'cts-'))
  dirs.push(root)
  git(root, 'init', '-q', '-b', 'main')
  put(root, files)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  return root
}
function put(root: string, files: Record<string, string | Buffer>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), c)
  }
}
function scan(root: string, ...args: string[]) {
  const r = spawnSync('bash', [script, ...args], { cwd: root, env: gitEnv, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

describe('check-token-shapes.sh, full scan', () => {
  for (const [name, token] of Object.entries(shapes)) {
    it(`refuses a ${name} shape and prints file:line only`, () => {
      const root = repo({ 'a.txt': 'fine\n', 'src/b.ts': `const x = 1\nconst v = '${token}'\n` })
      const r = scan(root)
      expect(r.code).toBe(1)
      expect(r.out.trim()).toBe('src/b.ts:2')
      expect(r.out + r.err).not.toContain(token)
    })
  }

  it('passes ordinary text that only looks a little like a shape', () => {
    const root = repo({ 'a.ts': `${ordinary.join('\n')}\n` })
    expect(scan(root)).toMatchObject({ code: 0, out: '' })
  })

  it('passes a value built from parts at run time', () => {
    const root = repo({
      'a.ts': `const S = ['xox', 'b-1234567890-abcdef'].join('')\nconst T = 'gh' + 'p_' + 'a'.repeat(36)\n`,
    })
    expect(scan(root).code).toBe(0)
  })

  it('skips lockfiles and binary files', () => {
    const token = shapes['github classic'] as string
    const root = repo({
      'pnpm-lock.yaml': `${token}\n`,
      'sub/yarn.lock': `${token}\n`,
      'bin.dat': Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`${token}\n`)]),
    })
    expect(scan(root)).toMatchObject({ code: 0, out: '' })
  })

  it('lists every hit, one per line, and reaches an untracked-looking nested path', () => {
    const root = repo({
      'a.ts': `x\n${shapes.gitlab}\n`,
      'deep/er/b.md': `${shapes.npm}\n\n${shapes.google}\n`,
    })
    const r = scan(root)
    expect(r.code).toBe(1)
    expect(r.out.trim().split('\n').sort()).toEqual(['a.ts:2', 'deep/er/b.md:1', 'deep/er/b.md:3'])
  })

  it('does not look at files git does not track', () => {
    const root = repo({ 'a.ts': 'x\n' })
    put(root, { 'loose.txt': `${shapes['github classic']}\n` })
    expect(scan(root).code).toBe(0)
  })

  it('rejects a bad argument list with exit 2', () => {
    const root = repo({ 'a.ts': 'x\n' })
    expect(scan(root, '--nope').code).toBe(2)
    expect(scan(root, '--base').code).toBe(2)
    expect(scan(root, '--base', 'no-such-rev').code).toBe(2)
  })
})

describe('check-token-shapes.sh --base', () => {
  it('ignores a shape already in the base and flags one added after it', () => {
    const old = shapes['aws akia'] as string
    const fresh = shapes.mailgun as string
    const root = repo({ 'a.ts': `old = '${old}'\n` })
    const base = git(root, 'rev-parse', 'HEAD')
    expect(scan(root).code).toBe(1)
    expect(scan(root, '--base', base)).toMatchObject({ code: 0, out: '' })
    put(root, { 'a.ts': `old = '${old}'\nline2\nnew = '${fresh}'\n` })
    git(root, 'commit', '-q', '-am', 'more')
    const r = scan(root, '--base', base)
    expect(r.code).toBe(1)
    expect(r.out.trim()).toBe('a.ts:3')
    expect(r.out + r.err).not.toContain(fresh)
  })

  it('sees a change that is not committed yet and a new staged file', () => {
    const root = repo({ 'a.ts': 'one\ntwo\n' })
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, { 'a.ts': `one\ntwo\n${shapes.openai}\n`, 'n.ts': `${shapes.sendgrid}\n` })
    git(root, 'add', 'n.ts')
    const r = scan(root, '--base', base)
    expect(r.code).toBe(1)
    expect(r.out.trim().split('\n').sort()).toEqual(['a.ts:3', 'n.ts:1'])
  })

  it('skips lockfiles in the added lines', () => {
    const root = repo({ 'a.ts': 'x\n' })
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, { 'pnpm-lock.yaml': `${shapes.npm}\n` })
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'lock')
    expect(scan(root, '--base', base).code).toBe(0)
  })
})

describe('check-token-shapes.sh allow list', () => {
  it('lets a reviewed entry through, keyed on path and the sha256 of the line text', () => {
    const line = `const v = '${shapes['slack bot']}'`
    const root = repo({ 'a.ts': `${line}\n` })
    expect(scan(root).code).toBe(1)
    put(root, {
      'scripts/token-shapes-allow.txt': `# reviewed\na.ts\t${sha(line)}\tinvented value for a parser test\n`,
    })
    expect(scan(root)).toMatchObject({ code: 0, out: '' })
  })

  it('does not let an entry for another path or another line text through', () => {
    const line = `const v = '${shapes['slack bot']}'`
    const root = repo({ 'a.ts': `${line}\n` })
    put(root, {
      'scripts/token-shapes-allow.txt': `b.ts\t${sha(line)}\tx\na.ts\t${sha(`${line} `)}\tx\n`,
    })
    expect(scan(root).code).toBe(1)
  })
})

describe('the repository itself', () => {
  it('keeps the allow list free of entries', () => {
    const entries = readFileSync(allowFile, 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    expect(entries).toEqual([])
  })

  it('holds no provider token shape in any tracked file', () => {
    const r = spawnSync('bash', [script], { cwd: join(here, '..'), env: gitEnv, encoding: 'utf8' })
    expect({ code: r.status, hits: r.stdout }).toEqual({ code: 0, hits: '' })
    // The whole-repo scan is CPU-bound in the regex (about 88 CPU-seconds on a Mac, 8.6 s on 18 cores, about 25 s on four),
    // timing-ok: the default 30 s would measure the machine, not the scanner; 120 s leaves room for a 4-core Mac under load
  }, 120_000)
})

// Stand-ins for a system tool, put first on PATH. Each runs the real tool unless its trigger is met.
function realTool(name: string) {
  return execFileSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim()
}
function shim(name: string, lines: string[]) {
  const d = mkdtempSync(join(tmpdir(), 'cts-shim-'))
  dirs.push(d)
  writeFileSync(join(d, name), ['#!/bin/bash', ...lines, `exec ${realTool(name)} "$@"`, ''].join('\n'))
  chmodSync(join(d, name), 0o755)
  return d
}
function scanWith(shimPath: string, root: string, ...args: string[]) {
  const env = { ...gitEnv, PATH: `${shimPath}:${process.env.PATH}` }
  const r = spawnSync('bash', [script, ...args], { cwd: root, env, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const failOn = (flag: string) => [
  `for a in "$@"; do [ "$a" = "${flag}" ] && { echo "simulated tool failure" >&2; exit 2; }; done`,
]

describe('check-token-shapes.sh, review fixes', () => {
  it('prints no token when sed writes a plain t for the tab escape (BSD sed)', () => {
    const tok = shapes.openai as string
    const root = repo({ 'src/b.ts': `const x = 1\nconst v = '${tok}'\n` })
    // BSD sed has no \t in a replacement: it writes the letter t.
    const d = '$'
    const bsd = shim('sed', [`args=(); for a in "$@"; do args+=("${d}{a//\\\\t/t}"); done`, `set -- "${d}{args[@]}"`])
    const r = scanWith(bsd, root)
    expect(r.out + r.err).not.toContain(tok)
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 1, out: 'src/b.ts:2' })
  })

  it('exits 2 when git grep fails in the full scan', () => {
    const root = repo({ 'a.ts': `${shapes.npm}\n` })
    expect(scanWith(shim('git', failOn('grep')), root).code).toBe(2)
  })

  it('exits 2 when git grep writes to stderr, even with exit 0 or 1, and prints no token', () => {
    const root = repo({ 'a.ts': `${shapes.npm}\n` })
    for (const code of [0, 1]) {
      const warn = shim('git', [
        `for a in "$@"; do [ "$a" = grep ] && { echo "warning: simulated" >&2; exit ${code}; }; done`,
      ])
      const r = scanWith(warn, root)
      expect(r.code, `exit ${code}`).toBe(2)
      expect(r.out + r.err).not.toContain(shapes.npm as string)
    }
  })

  it('exits 2 when git grep exits with a code other than 0 or 1, without a word on stderr', () => {
    const root = repo({ 'a.ts': 'x\n' })
    const quiet = shim('git', ['for a in "$@"; do [ "$a" = grep ] && exit 128; done'])
    expect(scanWith(quiet, root).code).toBe(2)
  })

  it('a clean tree passes and a hit is reported through git grep', () => {
    const clean = repo({ 'a.ts': 'const x = 1\n', 'b.ts': 'const y = 2\n' })
    expect(scan(clean)).toEqual({ code: 0, out: '', err: '' })
    const hit = repo({ 'a.ts': 'const x = 1\n', 'b.ts': `${shapes.npm}\n` })
    const r = scan(hit)
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 1, out: 'b.ts:1' })
  })

  it('a tracked file deleted from the work tree is skipped quietly, and the others are still scanned', () => {
    const root = repo({ 'gone.ts': `${shapes.npm}\n`, 'b.ts': 'x\n', 'c.ts': `\n${shapes.gitlab}\n` })
    rmSync(join(root, 'gone.ts'))
    const r = scan(root)
    expect({ code: r.code, out: r.out.trim(), err: r.err }).toEqual({
      code: 1,
      out: 'c.ts:2',
      err: expect.stringContaining('provider token shape'),
    })
  })

  it('a colon or a quote in a path prints only path:line, never the token', () => {
    const tok = shapes['github classic'] as string
    const root = repo({ 'a:b.ts': `x = "${tok}"\n`, 'q"uote.ts': `y = "${tok}"\n` })
    const r = scan(root)
    expect(r.out + r.err).not.toContain(tok)
    expect({ code: r.code, out: r.out.trim().split('\n').sort() }).toEqual({
      code: 1,
      out: ['a:b.ts:1', 'q"uote.ts:1'],
    })
  })

  it('skips a lockfile by its path field only: a hit in a file whose text names a lockfile still counts', () => {
    const root = repo({
      'a.ts': `// see yarn.lock ${shapes.npm}\n`,
      'x/Cargo.lock': `${shapes.npm}\n`,
      'my.lock': `${shapes.npm}\n`,
    })
    const r = scan(root)
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 1, out: 'a.ts:1' })
  })

  it('building a test repository starts no detached git maintenance that could outlive the commit', () => {
    const trace = join(mkdtempSync(join(tmpdir(), 'cts-trace-')), 'trace')
    dirs.push(dirname(trace))
    const root = repo({ 'a.txt': 'x\n' })
    put(root, { 'b.txt': 'y\n' })
    git(root, 'add', '-A')
    execFileSync('git', ['commit', '-q', '-m', 'second'], { cwd: root, env: { ...gitEnv, GIT_TRACE: trace } })
    // The trace names every child git starts; a "maintenance run" child is the detached writer.
    expect(readFileSync(trace, 'utf8')).not.toMatch(/maintenance run|\bgc\b/)
  })

  it('a scan of a repository of 2000 files finishes well inside the test timeout', () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 2000; i++) {
      files[`pkg${i % 40}/f${i}.ts`] = `${ordinary.join('\n')}\nconst n${i} = ${i}\n`.repeat(3)
    }
    files['pkg7/hit.ts'] = `ok\n${shapes.openai}\n`
    const root = repo(files)
    const t0 = Date.now()
    const r = scan(root)
    const secs = (Date.now() - t0) / 1000
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 1, out: 'pkg7/hit.ts:2' })
    expect(secs).toBeLessThan(15) // timing-ok: a loose bound, half the 30 s test timeout; the scan took 33 s on a Mac before git grep
  }, 60_000)

  it('exits 2 when grep fails while rechecking added lines', () => {
    const root = repo({ 'a.ts': 'x\n' })
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, { 'a.ts': `x\n${shapes.npm}\n` })
    expect(scanWith(shim('grep', failOn('-q')), root, '--base', base).code).toBe(2)
  })

  it('catches an added line whose text starts with "++ "', () => {
    const tok = shapes['github classic'] as string
    const root = repo({ 'a.txt': 'one\n' })
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, { 'a.txt': `one\n++ ${tok}\n` })
    const r = scan(root, '--base', base)
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 1, out: 'a.txt:2' })
  })

  it('reports a path with a space in --base mode', () => {
    const root = repo({ 'a.txt': 'one\n' })
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, { 'dir/my file.txt': `${shapes.gitlab}\n` })
    git(root, 'add', '-A')
    const r = scan(root, '--base', base)
    expect({ code: r.code, out: r.out.trim() }).toEqual({ code: 1, out: 'dir/my file.txt:1' })
  })

  for (const esc of ['\\n', '\\t', '\\r']) {
    for (const name of ['openai', 'aws akia']) {
      it(`catches a ${name} shape right after a written ${esc} (full and --base)`, () => {
        const tok = shapes[name] as string
        const root = repo({ 'a.ts': 'x\n' })
        const base = git(root, 'rev-parse', 'HEAD')
        put(root, { 'a.ts': `x\nconst s = "a${esc}${tok}"\n` })
        git(root, 'add', '-A')
        expect(scan(root)).toMatchObject({ code: 1, out: 'a.ts:2\n' })
        expect(scan(root, '--base', base)).toMatchObject({ code: 1, out: 'a.ts:2\n' })
      })
    }
  }

  it('does not treat a plain letter before the shape as a boundary', () => {
    const root = repo({ 'a.ts': `const s = "an${shapes.openai}"\nconst k = "n${shapes['aws akia']}"\n` })
    expect(scan(root)).toMatchObject({ code: 0, out: '' })
  })
})
