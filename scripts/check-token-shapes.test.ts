// gate-reads: scripts/check-token-shapes.sh scripts/token-shapes-allow.txt
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'check-token-shapes.sh')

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
  it('refuses every provider token shape, one per line and in a nested path, and prints file:line only', () => {
    const all = Object.entries(shapes)
    const root = repo({
      'a.txt': 'fine\n',
      'src/b.ts': `const x = 1\n${all.map(([, token]) => `const v = '${token}'\n`).join('')}`,
      'deep/er/c.md': `x\n${shapes.gitlab}\n`,
    })
    const r = scan(root)
    expect(r.code).toBe(1)
    const hits = new Set(r.out.trim().split('\n'))
    expect(all.filter((_, i) => !hits.has(`src/b.ts:${i + 2}`)).map(([name]) => name)).toEqual([])
    expect(hits.size).toBe(all.length + 1)
    expect(hits).toContain('deep/er/c.md:2')
    for (const [, token] of all) expect(r.out + r.err).not.toContain(token)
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

describe('check-token-shapes.sh, review fixes', () => {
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

  it('catches a shape right after a written \\n, \\t or \\r (full and --base)', () => {
    const lines = ['\\n', '\\t', '\\r'].flatMap((esc) =>
      ['openai', 'aws akia'].map((name) => `const s = "a${esc}${shapes[name]}"`),
    )
    const root = repo({ 'a.ts': 'x\n' })
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, { 'a.ts': `x\n${lines.join('\n')}\n` })
    git(root, 'add', '-A')
    const every = lines.map((_, i) => `a.ts:${i + 2}\n`).join('')
    expect(scan(root)).toMatchObject({ code: 1, out: every })
    expect(scan(root, '--base', base)).toMatchObject({ code: 1, out: every })
  })
})
