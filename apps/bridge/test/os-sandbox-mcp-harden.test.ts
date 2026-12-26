// The checks a locked session's MCP servers pass (guards/os-sandbox-mcp-harden.ts): the launcher, `${VAR}`, the owner's caches, and one
// server entry at a time. Throwaway folders and fake programs; nothing is started but the launcher itself.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { splitLine } from '../src/guards/command-line.ts'
import { makeLockedFolder } from '../src/guards/os-sandbox-mcp.ts'
import {
  expandVars,
  type HardenCtx,
  hardenMcpEntry,
  launcherText,
  OWNER_CACHE_KEYS,
  ownerCacheEnv,
} from '../src/guards/os-sandbox-mcp-harden.ts'
import { mcpLeftOutLine } from '../src/supervisor/launch-notes.ts'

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

  test('a second word that is not -- or a folder that is not there is a refusal, never a start', () => {
    const t = tree()
    writeFileSync(t.launcher, launcherText())
    chmodSync(t.launcher, 0o700)
    expect(Bun.spawnSync([t.launcher, t.mcpCwd, 'x', 'echo', 'hi']).exitCode).toBe(2)
    expect(Bun.spawnSync([t.launcher, join(t.root, 'gone'), '--', 'echo', 'hi']).exitCode).toBe(126)
  })
})

describe('the owner’s caches', () => {
  test('the login value when it is absolute and outside every writable root, else the default under the owner’s home', () => {
    const t = tree()
    const r = ownerCacheEnv(
      { npm_config_cache: join(t.bin, 'npmc'), XDG_CACHE_HOME: join(t.folder, '.cache'), PATH: t.bin },
      t.home,
      'linux',
      [t.folder],
    )
    expect('env' in r).toBe(true)
    if (!('env' in r)) return
    expect(r.env.npm_config_cache).toBe(join(t.bin, 'npmc'))
    expect(r.env.XDG_CACHE_HOME).toBe(join(t.home, '.cache'))
    for (const k of OWNER_CACHE_KEYS) expect(r.env[k]).toBeTruthy()
    for (const k of ['UV_CACHE_DIR', 'UV_TOOL_DIR', 'DENO_DIR', 'PIPX_HOME']) expect(OWNER_CACHE_KEYS).toContain(k)
    expect(r.env.PATH).toBe(t.bin)
  })
  test('a default inside a writable root (the folder is the home) is one reason, not a path into the folder', () => {
    const t = tree()
    expect(ownerCacheEnv({}, t.home, 'linux', [t.home])).toHaveProperty('why')
  })
})

describe('one server entry', () => {
  test('a folder with a space in its name is checked like any other', () => {
    const t = tree('tsbx mh-')
    writeFileSync(join(t.bin, 'r'), '#!/bin/sh\n', { mode: 0o755 })
    symlinkSync(t.folder, join(t.root, 'my link'))
    const a = t.folder
    const rel = a.slice(1)
    const kept = (w: string) => 'def' in hardenMcpEntry(stdio('serverbin', [w]), ctxOf(t))
    const out = [`x=${a}/evil`, `x:${rel}/evil`, `-ox=${a}`, `a,/${a}//evil b`, `x=${t.root}/my link/evil`]
    out.push(`--tool=${t.bin}/r`, `x:${a.replaceAll('/', '/'.repeat(200))}/evil`, `${'a '.repeat(50_000)}${a}`)
    for (const w of out) expect([w, kept(w)]).toEqual([w, false])
    for (const w of [`x=${a}2/evil`, `x:${rel}-old`, '--name=a b', `--tool=${t.bin}/serverbin`])
      expect([w, kept(w)]).toEqual([w, true])
  })

  test('a headersHelper in a folder with a space is used when its path, and only it, is in single quotes', () => {
    const t = tree('tsbx mh-')
    writeFileSync(join(t.folder, 'mine'), '#!/bin/sh\n', { mode: 0o755 })
    const h = `${t.bin}/serverbin`
    const run = (headersHelper: string) =>
      hardenMcpEntry({ type: 'http', url: 'https://x.example/mcp', headersHelper }, ctxOf(t))
    const ok = run(`'${h}' --flag`)
    const line = 'def' in ok ? (ok.def as { headersHelper: string }).headersHelper : ''
    expect(splitLine(line)).toEqual([t.launcher, t.mcpCwd, '--', h, '--flag'])
    const q = `'${h}'`
    const bad = [`${q};x`, `${q} ;x`, `'${h};x'`, `${q} ${q}`, `'${h}`, `${q}-x`, `"${h}"`, `'${t.folder}/mine'`]
    for (const w of bad) expect([w, 'def' in run(w)]).toEqual([w, false])
  })

  test('a program found only in the folder through PATH is not found', () => {
    const t = tree()
    mkdirSync(join(t.folder, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(t.folder, 'node_modules', '.bin', 'mine'), '#!/bin/sh\n')
    chmodSync(join(t.folder, 'node_modules', '.bin', 'mine'), 0o755)
    expect(why(hardenMcpEntry(stdio('mine'), ctxOf(t)))).toContain('not an absolute path')
  })

  test('a runner path flag goes through the path rule', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const f of ['--project', '--directory', '--with-requirements', '--prefix'])
      expect(why(hardenMcpEntry(stdio('uv', [f, join(t.folder, 'x')]), c))).toContain('a session can write')
  })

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

  test('round 4: a venv’s python runs as the real interpreter, whatever the link chain says; a link chain into a writable folder is refused (cases A and B)', () => {
    const t = tree()
    mkdirSync(join(t.root, 'venv', 'bin'), { recursive: true })
    symlinkSync(join(t.bin, 'python3'), join(t.root, 'venv', 'bin', 'python3'))
    const c = ctxOf(t)
    const r = hardenMcpEntry(stdio(join(t.root, 'venv', 'bin', 'python3'), ['-m', 'pkg']), c)
    expect('def' in r && (r.def as { args: string[] }).args[2]).toBe(join(t.bin, 'python3'))
    // case A: a folder link O/venv -> F/.venv, F being a session folder
    mkdirSync(join(t.folder, '.venv', 'bin'), { recursive: true })
    writeFileSync(join(t.folder, '.venv', 'bin', 'python'), '#!/bin/sh\n')
    chmodSync(join(t.folder, '.venv', 'bin', 'python'), 0o755)
    symlinkSync(join(t.folder, '.venv'), join(t.root, 'venv-link'))
    expect(hardenMcpEntry(stdio(join(t.root, 'venv-link', 'bin', 'python'), ['-m', 'pkg']), c)).toHaveProperty('why')
    // case B: a file link O/bin/py -> F/.venv/bin/python
    symlinkSync(join(t.folder, '.venv', 'bin', 'python'), join(t.root, 'venv', 'bin', 'py'))
    expect(hardenMcpEntry(stdio(join(t.root, 'venv', 'bin', 'py')), c)).toHaveProperty('why')
  })

  test('round 4: a relative path resolves from "/": judged as "/" + path; a -m module whose first part is a top-level folder holding a writable root is refused', () => {
    const t = tree()
    const c = ctxOf(t)
    const rel = join(t.folder, 'x').slice(1) // home/.../folder/x, which from "/" is inside the folder
    const first = rel.split('/')[0] as string
    expect(why(hardenMcpEntry(stdio('node', [rel]), c))).toContain('a session can write')
    expect(why(hardenMcpEntry(stdio('node', [`--root=${rel}`]), c))).toContain('a session can write')
    expect(why(hardenMcpEntry(stdio('python3', ['-m', `${first}.x`]), c))).toContain('top-level folder')
    expect(hardenMcpEntry(stdio('python3', ['-m', 'json.tool']), c)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('npx', ['-y', '@scope/pkg', 'owner/repo']), c)).toHaveProperty('def')
  })

  test('round 4: a short flag with an attached value (-C.., -C../x, -C.) is caught by the . and .. rule', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const a of ['-C..', '-C.', '-C../x', '-r..'])
      expect([a, 'def' in hardenMcpEntry(stdio('node', [a]), c)]).toEqual([a, false])
    for (const a of ['-y', '-Cfoo', '-p3000'])
      expect([a, 'def' in hardenMcpEntry(stdio('npx', [a, 'pkg']), c)]).toEqual([a, true])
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

describe('lock 4 round 2, 5: the launcher pins TMPDIR and unsets DEVELOPER_DIR and SDKROOT, for a server and for a headersHelper', () => {
  test('the launcher starts the program with TMPDIR next to itself and no DEVELOPER_DIR or SDKROOT, whatever it was started with', () => {
    const t = tree()
    writeFileSync(t.launcher, launcherText())
    chmodSync(t.launcher, 0o700)
    const r = Bun.spawnSync([t.launcher, t.mcpCwd, '--', 'sh', '-c', 'echo "[$DEVELOPER_DIR][$SDKROOT][$TMPDIR]"'], {
      env: { PATH: process.env.PATH ?? '', DEVELOPER_DIR: '/x', SDKROOT: '/y', TMPDIR: '/tmp/theirs' },
    })
    expect(r.stdout.toString().trim()).toBe(`[][][${join(t.root, 'talos', 'guards', 'mcp-tmp')}]`)
  })

  // a headersHelper inherits its PATH as it is, so the launcher must find its own folder without looking a program up there
  test('a `dirname` planted on the PATH does not choose TMPDIR', () => {
    const t = tree()
    writeFileSync(t.launcher, launcherText())
    chmodSync(t.launcher, 0o700)
    writeFileSync(join(t.bin, 'dirname'), '#!/bin/sh\necho /planted\n', { mode: 0o755 })
    const r = Bun.spawnSync([t.launcher, t.mcpCwd, '--', '/bin/sh', '-c', 'echo "[$TMPDIR]"'], {
      env: { PATH: `${t.bin}:/usr/bin:/bin` },
    })
    expect(r.stdout.toString().trim()).toBe(`[${join(t.root, 'talos', 'guards', 'mcp-tmp')}]`)
  })

  test('a launcher path with a shell character is a reason, a plain space is quoted', () => {
    const t = tree()
    const web = { type: 'http', url: 'https://x.example/mcp', headersHelper: `${t.bin}/serverbin` }
    for (const bad of ["a'b", 'a;b', 'a$b', 'a\tb', 'a\u00a0b'].map((n) => `${t.root}/${n}/mcp-launch.sh`))
      expect(why(hardenMcpEntry(web, { ...ctxOf(t), launcher: bad }))).toContain('the Talos folder’s path')
    // the folder the launcher moves to is Talos's own too
    expect(why(hardenMcpEntry(web, { ...ctxOf(t), mcpCwd: `${t.root}/a'b` }))).toContain('the Talos folder’s path')
    const spaced = `${t.root}/with space/mcp-launch.sh`
    const r = hardenMcpEntry(web, { ...ctxOf(t), launcher: spaced })
    const line = 'def' in r ? (r.def as { headersHelper: string }).headersHelper : ''
    expect(line).toBe(`'${spaced}' ${t.mcpCwd} -- ${t.bin}/serverbin`)
    // a server entry is not affected: Claude Code starts it without a shell
    expect(hardenMcpEntry(stdio('npx', ['-y', 'pkg']), { ...ctxOf(t), launcher: spaced })).toHaveProperty('def')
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

  test('a file: address is a path in any case and with a host, and a plain one outside the folders passes', () => {
    const { t, c } = withCurl()
    for (const w of [
      `FILE://${t.shared}/evil.dat`,
      `file://localhost${t.shared}/evil.dat`,
      `File:///${t.shared.slice(1)}/evil.dat`,
    ])
      expect(why(hardenMcpEntry(stdio('node', [w]), c)), w).toContain('a session can write')
    expect(ok(hardenMcpEntry(stdio('node', [`file://localhost${t.bin}/ok.dat`]), c))).toBe(true)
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

// #2042: a whole argument that is one plain https address may hold a `?`; anything around it is judged like every other word
test('only a plain https address is excused from the shell-character rule', () => {
  const judge = (url: string) => why(hardenMcpEntry(stdio('npx', ['-y', 'mcp-remote', url]), ctxOf(tree())))
  for (const ok of ['https://host/mcp?x=1', 'https://h.example:8443/a/b?k=v#f'])
    expect([ok, judge(ok)]).toEqual([ok, ''])
  for (const bad of [
    'https://host/x?a=1&b=2',
    'https://host/x;sh',
    'https://host/x`sh`',
    'https://host/x?y\n',
    'http://host/x?y=1',
    '--url=https://host/x?y',
    'https://u@host/x?y',
  ])
    expect([bad, judge(bad)]).toEqual([bad, 'an argument has a character a shell reads'])
})

describe('a reason never echoes owner text that is not a plain name', () => {
  test('an env key that is a token, a path or has a line break is "an env name"; a plain one is said as it is', () => {
    const t = tree()
    const bad = [
      `ghp_${'a1B2'.repeat(9)}=x`,
      'NODE_OPTIONS=--require /home/alex/priv.js',
      'A\nB: forged line',
      '/home/alex/priv.js',
      'K'.repeat(65),
    ]
    for (const key of bad) {
      const w = why(hardenMcpEntry(stdio('npx', ['-y', 'pkg'], { [key]: 'v' }), ctxOf(t)))
      expect(w).toMatch(/^its env sets an env name, which (?:changes what runs|is not a name Talos lets through)$/)
      const said = mcpLeftOutLine([{ name: 's', why: w }])
      expect(said).toStartWith('The extra lock left out this MCP server: s (its env sets an env name, which ')
      for (const leak of ['ghp_', 'priv.js', 'forged', '\n', 'KKKK']) expect(said).not.toContain(leak)
    }
    expect(why(hardenMcpEntry(stdio('npx', ['-y', 'pkg'], { NODE_OPTIONS: 'v' }), ctxOf(t)))).toBe(
      'its env sets NODE_OPTIONS, which changes what runs',
    )
    expect(expandVars(`\${${'V'.repeat(70)}}`, {})).toEqual({ why: 'it names a variable, which is not set' })
  })
})
