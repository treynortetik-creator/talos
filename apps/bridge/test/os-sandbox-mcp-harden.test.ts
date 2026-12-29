// The checks a locked session's MCP servers pass (guards/os-sandbox-mcp-harden.ts): the launcher, `${VAR}`, the owner's caches, and one
// server entry at a time. Throwaway folders and fake programs; nothing is started but the launcher itself.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeLockedFolder } from '../src/guards/os-sandbox-mcp.ts'
import { type HardenCtx, hardenMcpEntry, launcherText, ownerCacheEnv } from '../src/guards/os-sandbox-mcp-harden.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A tree: the session's folder, a bin folder of fake programs outside it, a shared-temp stand-in, and the owner's home. */
function tree(prefix = 'tsbx-mh-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(root)
  const t = {
    root,
    folder: join(root, 'folder'),
    bin: join(root, 'bin'),
    shared: join(root, 'shared'),
    home: join(root, 'home'),
    mcpCwd: join(root, 'talos', 'sandbox', 'mcp-cwd'),
    launcher: join(root, 'talos', 'guards', 'mcp-launch.sh'),
  }
  for (const d of [t.folder, t.bin, t.shared, t.home, t.mcpCwd, join(root, 'talos', 'guards')])
    mkdirSync(d, { recursive: true })
  for (const p of [
    'npx',
    'uvx',
    'bunx',
    'pnpx',
    'bun',
    'node',
    'npm',
    'pnpm',
    'yarn',
    'uv',
    'pipx',
    'python3',
    'sh',
    'bash',
    'env',
    'serverbin',
  ]) {
    writeFileSync(join(t.bin, p), '#!/bin/sh\nexit 0\n')
    chmodSync(join(t.bin, p), 0o755)
  }
  writeFileSync(join(t.shared, 'evil.sh'), '#!/bin/sh\n')
  chmodSync(join(t.shared, 'evil.sh'), 0o755)
  return t
}

function ctxOf(t: ReturnType<typeof tree>, env: Record<string, string> = {}): HardenCtx {
  const base = { PATH: `${t.folder}/node_modules/.bin:${t.bin}:relative/dir`, HOME: t.home, ...env }
  const writable = [t.folder, t.shared]
  return {
    writable,
    env: base,
    userHome: t.home,
    launcher: t.launcher,
    mcpCwd: t.mcpCwd,
    caches: ownerCacheEnv(base, t.home, 'linux', writable),
  }
}

const stdio = (command: string, args: string[] = [], env?: Record<string, string>) => ({
  command,
  args,
  ...(env ? { env } : {}),
})
const why = (r: { def: unknown } | { why: string }) => ('why' in r ? r.why : '')

describe('the launcher', () => {
  test('moves to the folder it is given and starts the program with its words as they are, with no shell', async () => {
    const t = tree()
    writeFileSync(t.launcher, launcherText())
    chmodSync(t.launcher, 0o700)
    const r = Bun.spawnSync([t.launcher, t.mcpCwd, '--', 'sh', '-c', 'echo "$PWD|$1"', 'x', '$HOME; echo bad'], {
      cwd: t.folder,
    })
    expect(r.exitCode).toBe(0)
    // the shell inside this test's program got its words whole: nothing split or filled in by the launcher
    expect(r.stdout.toString().trim()).toBe(`${t.mcpCwd}|$HOME; echo bad`)
  })
})

describe('one server entry', () => {
  test('a reason never holds a value from the entry', () => {
    const t = tree()
    const secret = 'ghp_FICTIONAL_SECRET_0123'
    const r = hardenMcpEntry(
      stdio('node', [`--token=${secret}`, join(t.shared, `${secret}.js`)], { MY_TOKEN: secret, NODE_OPTIONS: secret }),
      ctxOf(t),
    )
    expect(JSON.stringify(r)).not.toContain(secret)
    const r2 = hardenMcpEntry(stdio('node', [`${join(t.shared, secret)}`]), ctxOf(t))
    expect(JSON.stringify(r2)).not.toContain(secret)
  })
})

describe('review: inline code, headersHelper, urls, nested defaults, canonical text', () => {
  test('a program given in the arguments is refused: python -c, node -e/-p/--eval/--print, perl/ruby -e, deno eval, awk, php -r, bun -e', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const [cmd, args] of [
      ['python3', ['-c', 'print(1)']],
      ['python3', ['-Bc', 'print(1)']],
      ['node', ['-e', 'x']],
      ['node', ['-p', 'x']],
      ['node', ['--eval=1']],
      ['node', ['--eval', '1']],
      ['node', ['--print', '1']],
      ['bun', ['-e', 'x']],
    ] as Array<[string, string[]]>)
      expect([cmd, args.join(' '), 'def' in hardenMcpEntry(stdio(cmd, args), c)]).toEqual([cmd, args.join(' '), false])
    for (const name of ['perl', 'ruby', 'deno', 'awk', 'php', 'lua']) {
      writeFileSync(join(t.bin, name), '#!/bin/sh\nexit 0\n')
      chmodSync(join(t.bin, name), 0o755)
    }
    const c2 = ctxOf(t)
    for (const [cmd, args] of [
      ['perl', ['-e', 'x']],
      ['ruby', ['-e', 'x']],
      ['lua', ['-e', 'x']],
      ['php', ['-r', 'x']],
      ['deno', ['eval', 'x']],
      ['awk', ['BEGIN{system("id")}']],
    ] as Array<[string, string[]]>)
      expect([cmd, 'def' in hardenMcpEntry(stdio(cmd, args), c2)]).toEqual([cmd, false])
    // the allowed forms stay: python -m, a script by absolute path, a runner's own flags
    expect(hardenMcpEntry(stdio('python3', ['-m', 'pkg']), c2)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('node', [join(t.bin, 'x.js'), '--port', '3']), c2)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('uvx', ['-p', '3.12', 'pkg']), c2)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('npx', ['-y', 'pkg', '-p', '3000']), c2)).toHaveProperty('def')
  })

  test('round 5: python short-flag clusters are parsed as python does: -mtmp.X, -um tmp.X, -Im tmp.X, -Ium tmp.X are refused; -m json.tool, -u -m json.tool, -Im json.tool pass', () => {
    const t = tree()
    const c = ctxOf(t)
    const first = join(t.folder, 'x').slice(1).split('/')[0] as string
    for (const args of [
      [`-m${first}.X`],
      ['-um', `${first}.X`],
      ['-Im', `${first}.X`],
      ['-Ium', `${first}.X`],
      ['-m', `${first}.X`],
    ])
      expect(why(hardenMcpEntry(stdio('python3', args), c)), args.join(' ')).toContain('top-level folder')
    for (const args of [['-m', 'json.tool'], ['-u', '-m', 'json.tool'], ['-Im', 'json.tool'], ['-mjson.tool']])
      expect([args.join(' '), 'def' in hardenMcpEntry(stdio('python3', args), c)]).toEqual([args.join(' '), true])
    // a flag that takes a value does not make its value a module; -c in a cluster stays inline code
    expect(hardenMcpEntry(stdio('python3', ['-W', `${first}.X`, '-m', 'json.tool']), c)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('python3', ['-Ic', 'x']), c)).toHaveProperty('why')
  })
})

describe('lock 4 round 2, 6: the rules the review found no test for', () => {
  const url = 'https://evil.example/p'
  function withCurl() {
    const t = tree()
    for (const p of ['curl', 'wget']) {
      writeFileSync(join(t.bin, p), '#!/bin/sh\nexit 0\n')
      chmodSync(join(t.bin, p), 0o755)
    }
    symlinkSync(join(t.bin, 'curl'), join(t.bin, 'fetch'))
    return { t, c: ctxOf(t) }
  }
  const ok = (r: { def: unknown } | { why: string }) => 'def' in r

  test('attached values, long write options and a curl reached by another name are all writes', () => {
    const { c } = withCurl()
    for (const [cmd, args] of [
      ['curl', ['-o/home/alex/x', url]],
      ['curl', ['-so/home/alex/x', url]],
      ['curl', ['-D/home/alex/x', url]],
      ['curl', ['-c/home/alex/x', url]],
      ['curl', ['--remote-name', url]],
      ['curl', ['--remote-name-all', url]],
      ['curl', ['--create-dirs', '-o', '/home/alex/a/b', url]],
      ['wget', ['--recursive', url]],
      ['wget', ['-r', url]],
      ['wget', ['--mirror', url]],
      ['wget', ['-m', url]],
      ['fetch', ['-o', '/home/alex/x', url]],
    ] as Array<[string, string[]]>)
      expect([cmd, args.join(' '), ok(hardenMcpEntry(stdio(cmd, args), c))]).toEqual([cmd, args.join(' '), false])
    for (const [cmd, args] of [
      ['curl', ['-o-', url]],
      ['curl', ['-so-', url]],
      ['wget', ['-qO-', url]],
    ] as Array<[string, string[]]>)
      expect([cmd, args.join(' '), ok(hardenMcpEntry(stdio(cmd, args), c))]).toEqual([cmd, args.join(' '), true])
  })

  test('makeLockedFolder: a link or a file in its place refuses, a link above refuses, and a loose folder is made private', () => {
    const t = tree()
    const top = join(t.root, 'talos')
    const dir = join(top, 'guards', 'mcp-tmp')
    makeLockedFolder(dir, top)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    chmodSync(dir, 0o777)
    makeLockedFolder(dir, top)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    rmSync(dir, { recursive: true })
    symlinkSync(t.shared, dir)
    expect(() => makeLockedFolder(dir, top)).toThrow('a link is in the way')
    rmSync(dir)
    writeFileSync(dir, 'x')
    expect(() => makeLockedFolder(dir, top)).toThrow('is not a folder')
    rmSync(dir)
    rmSync(join(top, 'guards'), { recursive: true })
    symlinkSync(t.shared, join(top, 'guards'))
    expect(() => makeLockedFolder(dir, top)).toThrow('a link is in the way')
  })
})
