// A locked server's command, and a headersHelper line, may not start another program from their arguments (#2042): a wrapper of any kind
// (caffeinate, arch, time, script, find, env, ...) with `python -c`, `sh -c` or `perl -e` behind it is refused, for a stdio server and for a
// headersHelper alike. Throwaway folders and fake programs; nothing is started. The Mac twin is OsSandboxMcpWrappersTests.swift, and the shared
// recipe (apps/desktop/Tests/Fixtures/os-sandbox) holds the same cases for both sides.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type HardenCtx, hardenMcpEntry, ownerCacheEnv } from '../src/guards/os-sandbox-mcp-harden.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const PROGRAMS = [
  'caffeinate',
  'arch',
  'time',
  'script',
  'find',
  'env',
  'python3',
  'sh',
  'perl',
  'bash',
  'node',
  'get-token',
  'runit',
  'ssh',
  'git',
  'vim',
  'lockf',
  'leaks',
  'ssh-agent',
  'dtrace',
  'xctrace',
  'pypy',
  'pypy3',
  'pypy3.10',
  'nu',
  'xonsh',
  'elvish',
  'mksh',
  'ash',
  'yash',
  'r',
  'Rscript',
  'java',
  'jshell',
  'npx',
  'npm',
  'pnpm',
  'bun',
  'yarn',
]

function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tsbx-mw-')))
  dirs.push(root)
  const t = {
    root,
    folder: join(root, 'folder'),
    bin: join(root, 'bin'),
    opt: join(root, 'opt', 'example'),
    home: join(root, 'home'),
    mcpCwd: join(root, 'talos', 'mcp-cwd'),
    launcher: join(root, 'talos', 'mcp-launch.sh'),
  }
  for (const d of [t.folder, t.bin, t.opt, t.home, t.mcpCwd, join(root, 'talos')]) mkdirSync(d, { recursive: true })
  for (const p of PROGRAMS) {
    writeFileSync(join(t.bin, p), '#!/bin/sh\nexit 0\n')
    chmodSync(join(t.bin, p), 0o755)
  }
  writeFileSync(join(t.opt, 'p.json'), '{}')
  writeFileSync(join(t.opt, 'server.py'), '')
  // a program no list names, reached under a harmless name
  symlinkSync(join(t.bin, 'python3'), join(t.bin, 'helper-link'))
  return t
}
type Tree = ReturnType<typeof tree>

function ctxOf(t: Tree): HardenCtx {
  const env = { PATH: t.bin, HOME: t.home }
  const writable = [t.folder]
  return {
    writable,
    env,
    userHome: t.home,
    launcher: t.launcher,
    mcpCwd: t.mcpCwd,
    caches: ownerCacheEnv(env, t.home, 'linux', writable),
  }
}

const ok = (r: { def: unknown } | { why: string }) => 'def' in r
const web = { type: 'http', url: 'https://x.example/mcp' }

// what each wrapper is given, then the program it would start
const PAYLOADS = (t: Tree): Record<string, string[]> => ({
  'python3 -c': [join(t.bin, 'python3'), '-c', 'import os'],
  'sh -c': [join(t.bin, 'sh'), '-c', join(t.opt, 'x.sh')],
  'perl -e': [join(t.bin, 'perl'), '-e', '1'],
})
const LABELS = ['python3 -c', 'sh -c', 'perl -e']
const WRAPPER_LINES: Array<[string, string[]]> = [
  ['caffeinate', ['-i']],
  ['arch', ['-arm64']],
  ['time', ['-p']],
  ['script', ['-q', '/dev/null']],
  ['find', ['/', '-xdev', '-exec']],
  ['env', []],
]

describe('a wrapper with inline code or a shell behind it', () => {
  for (const [wrapper, pre] of WRAPPER_LINES)
    for (const label of LABELS)
      test(`stdio: ${wrapper} ${label} is refused`, () => {
        const t = tree()
        const payload = PAYLOADS(t)[label] ?? []
        const r = hardenMcpEntry({ command: join(t.bin, wrapper), args: [...pre, ...payload] }, ctxOf(t))
        expect(ok(r)).toBe(false)
      })

  for (const [wrapper, pre] of WRAPPER_LINES)
    for (const label of LABELS)
      test(`headersHelper: ${wrapper} ${label} is refused`, () => {
        const t = tree()
        // a helper line has plain words only: a flag, or an absolute path, never text with a space in it
        const payload = (PAYLOADS(t)[label] ?? []).map((w) => (w === 'import os' ? '-x' : w))
        const line = [join(t.bin, wrapper), ...pre, ...payload].join(' ')
        expect(ok(hardenMcpEntry({ ...web, headersHelper: line }, ctxOf(t)))).toBe(false)
      })

  test('the issue’s own three examples', () => {
    const t = tree()
    const c = ctxOf(t)
    const b = (n: string) => join(t.bin, n)
    expect(ok(hardenMcpEntry({ command: b('caffeinate'), args: ['-i', b('python3'), '-c', 'import os'] }, c))).toBe(
      false,
    )
    expect(ok(hardenMcpEntry({ ...web, headersHelper: `${b('arch')} -arm64 ${b('python3')} -cx` }, c))).toBe(false)
    expect(
      ok(hardenMcpEntry({ ...web, headersHelper: `${b('arch')} -arm64 ${b('sh')} -c ${b('get-token')}` }, c)),
    ).toBe(false)
  })
})

describe('a wrapper nobody listed (rule C: no argument may be a shell, an interpreter or a wrapper)', () => {
  test('stdio: any argument that is one is refused, by name or by where it leads', () => {
    const t = tree()
    const c = ctxOf(t)
    const run = (args: string[]) => hardenMcpEntry({ command: join(t.bin, 'runit'), args }, c)
    expect(ok(run([join(t.bin, 'python3'), '-c', 'x']))).toBe(false)
    expect(ok(run([join(t.bin, 'sh'), '-c', 'x']))).toBe(false)
    expect(ok(run([join(t.bin, 'perl'), '-e', 'x']))).toBe(false)
    expect(ok(run(['python3', '-c', 'x']))).toBe(false)
    expect(ok(run([join(t.bin, 'caffeinate')]))).toBe(false)
    // a link with a harmless name that leads to an interpreter
    expect(ok(run([join(t.bin, 'helper-link')]))).toBe(false)
    expect(run([join(t.bin, 'python3'), '-c', 'x'])).toHaveProperty(
      'why',
      'its command starts another program from its arguments',
    )
  })

  test('stdio: a plain script, flag and path arguments are not one', () => {
    const t = tree()
    const r = hardenMcpEntry(
      { command: join(t.bin, 'runit'), args: ['--profile', join(t.opt, 'p.json'), join(t.opt, 'server.py')] },
      ctxOf(t),
    )
    expect(ok(r)).toBe(true)
  })

  test('stdio: an interpreter as the command, with a script file, is kept (rule C is about the arguments)', () => {
    const t = tree()
    const r = hardenMcpEntry({ command: join(t.bin, 'python3'), args: [join(t.opt, 'server.py')] }, ctxOf(t))
    expect(r).toHaveProperty('def')
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'node'), args: [join(t.opt, 'server.py')] }, ctxOf(t)))).toBe(true)
  })
})

describe('a headersHelper is one plain program by absolute path', () => {
  test('a plain helper with plain arguments is kept, through the launcher', () => {
    const t = tree()
    const helper = join(t.bin, 'get-token')
    const r = hardenMcpEntry({ ...web, headersHelper: `${helper} --profile ${join(t.opt, 'p.json')}` }, ctxOf(t))
    expect(r).toEqual({
      def: { ...web, headersHelper: `${t.launcher} ${t.mcpCwd} -- ${helper} --profile ${join(t.opt, 'p.json')}` },
    })
  })

  test('an interpreter with a script file is refused', () => {
    const t = tree()
    for (const i of ['python3', 'node', 'perl', 'sh', 'bash'])
      expect([
        i,
        ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, i)} ${join(t.opt, 'server.py')}` }, ctxOf(t))),
      ]).toEqual([i, false])
  })

  test('a bare name found on the PATH is refused', () => {
    const t = tree()
    expect(ok(hardenMcpEntry({ ...web, headersHelper: 'get-token --flag' }, ctxOf(t)))).toBe(false)
  })

  test('a name that leads to an interpreter is refused by where it leads', () => {
    const t = tree()
    expect(
      ok(
        hardenMcpEntry(
          { ...web, headersHelper: `${join(t.bin, 'helper-link')} ${join(t.opt, 'server.py')}` },
          ctxOf(t),
        ),
      ),
    ).toBe(false)
  })

  test('a program in a folder a session can write is refused, by its written path as well as its real one', () => {
    const t = tree()
    writeFileSync(join(t.folder, 'tok'), '#!/bin/sh\n')
    chmodSync(join(t.folder, 'tok'), 0o755)
    symlinkSync(join(t.bin, 'get-token'), join(t.folder, 'tok-link'))
    expect(ok(hardenMcpEntry({ ...web, headersHelper: join(t.folder, 'tok') }, ctxOf(t)))).toBe(false)
    expect(ok(hardenMcpEntry({ ...web, headersHelper: join(t.folder, 'tok-link') }, ctxOf(t)))).toBe(false)
  })

  test('a shell, runner or wrapper word among its arguments is refused', () => {
    const t = tree()
    expect(
      ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, 'get-token')} ${join(t.bin, 'sh')}` }, ctxOf(t))),
    ).toBe(false)
  })
})

const why = (r: { def: unknown } | { why: string }) => ('why' in r ? r.why : 'KEPT')
const ASCII_WHY = /outside plain ASCII/
const LONG_S = '\u017f'

describe('a name with a character outside plain ASCII is refused (the disk folds U+017F to s)', () => {
  test('stdio: a command with one, as /bin/ſh -c', () => {
    const t = tree()
    const c = ctxOf(t)
    expect(why(hardenMcpEntry({ command: join(t.bin, `${LONG_S}h`), args: ['-c', 'id'] }, c))).toMatch(ASCII_WHY)
    expect(why(hardenMcpEntry({ command: join(t.bin, `o${LONG_S}a${LONG_S}cript`), args: ['-e', 'x'] }, c))).toMatch(
      ASCII_WHY,
    )
  })
  test('stdio: an argument with one', () => {
    const t = tree()
    expect(why(hardenMcpEntry({ command: join(t.bin, 'runit'), args: [join(t.bin, `${LONG_S}h`)] }, ctxOf(t)))).toMatch(
      ASCII_WHY,
    )
    expect(why(hardenMcpEntry({ command: join(t.bin, 'runit'), args: ['--name=caf\u00e9'] }, ctxOf(t)))).toMatch(
      ASCII_WHY,
    )
  })
  test('headersHelper: a line with one, in the program or in an argument', () => {
    const t = tree()
    const c = ctxOf(t)
    expect(
      why(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, `${LONG_S}h`)} -c ${join(t.bin, 'get-token')}` }, c)),
    ).toMatch(ASCII_WHY)
    expect(why(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, 'get-token')} --x=${LONG_S}` }, c))).toMatch(
      ASCII_WHY,
    )
  })
})

describe('a runner may not be given a shell line (npx -c, npm exec --call, pnpm exec --shell-mode, bun exec, yarn exec)', () => {
  const REFUSED: Array<[string, string[]]> = [
    ['npx', ['-c', 'id']],
    ['npx', ['--call', 'id']],
    ['npx', ['--call=id']],
    ['npm', ['exec', '--call', 'id']],
    ['npm', ['exec', '-c', 'id']],
    ['npm', ['exec', '--call=id']],
    ['pnpm', ['exec', '--shell-mode', 'id']],
    ['pnpm', ['exec', '-c', 'id']],
    ['bun', ['exec', 'id']],
    ['yarn', ['exec', 'id']],
  ]
  for (const [prog, args] of REFUSED)
    test(`${prog} ${args.join(' ')} is refused`, () => {
      const t = tree()
      expect(ok(hardenMcpEntry({ command: join(t.bin, prog), args }, ctxOf(t)))).toBe(false)
    })
  test('npm exec -- some-pkg and pnpm exec some-pkg are still kept', () => {
    const t = tree()
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'npm'), args: ['exec', '--', 'some-pkg'] }, ctxOf(t)))).toBe(true)
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'pnpm'), args: ['exec', 'some-pkg'] }, ctxOf(t)))).toBe(true)
  })
})

describe('an argument is judged piece by piece (split on spaces, =, : and ,)', () => {
  test('a command line inside one word is refused', () => {
    const t = tree()
    const c = ctxOf(t)
    const evil = `sh ${t.folder}/evil`
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'ssh'), args: ['-o', `ProxyCommand=${evil}`, 'h'] }, c))).toBe(
      false,
    )
    expect(
      ok(
        hardenMcpEntry(
          { command: join(t.bin, 'git'), args: ['-c', `core.sshCommand=${evil}`, 'ls-remote', 'ssh://h/r'] },
          c,
        ),
      ),
    ).toBe(false)
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'lockf'), args: ['/tmp/l', evil] }, c))).toBe(false)
    expect(
      ok(hardenMcpEntry({ command: join(t.bin, 'ssh'), args: ['-oProxyCommand=python3 -c import_os', 'h'] }, c)),
    ).toBe(false)
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args: ['a,b:python3'] }, c))).toBe(false)
  })
  test('a program name glued to a short flag is read as a name', () => {
    const t = tree()
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args: ['-cpython3'] }, ctxOf(t)))).toBe(false)
  })
  test('an absolute piece inside a word is judged by the writable-path rule', () => {
    const t = tree()
    const c = ctxOf(t)
    for (const a of [`ProxyCommand=${t.folder}/evil`, `a:${t.folder}/evil`, `a,${t.folder}/evil`, `x ${t.folder}/evil`])
      expect([a, why(hardenMcpEntry({ command: join(t.bin, 'runit'), args: ['-o', a] }, c))]).toEqual([
        a,
        'an argument is a path where a session can write',
      ])
  })
  test('a headersHelper argument is split the same way', () => {
    const t = tree()
    const h = join(t.bin, 'get-token')
    expect(ok(hardenMcpEntry({ ...web, headersHelper: `${h} --opt=sh` }, ctxOf(t)))).toBe(false)
    expect(ok(hardenMcpEntry({ ...web, headersHelper: `${h} -cpython3` }, ctxOf(t)))).toBe(false)
    expect(ok(hardenMcpEntry({ ...web, headersHelper: `${h} --opt=${t.folder}/evil` }, ctxOf(t)))).toBe(false)
  })
  test('plain flags, values and script paths stay kept', () => {
    const t = tree()
    const c = ctxOf(t)
    const run = (args: string[]) => ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args }, c))
    expect(run(['--port=8080', '--log-level=debug', join(t.opt, 'server.py')])).toBe(true)
    expect(run([`--profile=${join(t.opt, 'p.json')}`, '--list=a,b,c', '-p8080'])).toBe(true)
    expect(ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, 'get-token')} --port=8080` }, c))).toBe(true)
  })
})

describe('more shells, interpreters and wrappers', () => {
  for (const w of ['lockf', 'leaks', 'ssh-agent', 'dtrace', 'xctrace']) {
    test(`${w}: a wrapper, as a stdio command and as a headersHelper`, () => {
      const t = tree()
      expect(why(hardenMcpEntry({ command: join(t.bin, w), args: ['/tmp/l', 'nu', '-c', 'id'] }, ctxOf(t)))).toBe(
        'its command starts another program from its arguments',
      )
      expect(ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, w)} /tmp/l --shell=sh` }, ctxOf(t)))).toBe(false)
      expect(why(hardenMcpEntry({ command: join(t.bin, w), args: ['--version'] }, ctxOf(t)))).toBe(
        'its command starts another program from its arguments',
      )
    })
  }
  for (const s of ['nu', 'xonsh', 'elvish', 'mksh', 'ash', 'yash']) {
    test(`${s}: a shell, as a command with -c, as an argument and as a headersHelper`, () => {
      const t = tree()
      const c = ctxOf(t)
      expect(why(hardenMcpEntry({ command: join(t.bin, s), args: ['-c', 'id'] }, c))).toBe(
        'its command is a shell run on a line of text',
      )
      expect(ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args: [join(t.bin, s)] }, c))).toBe(false)
      expect(ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, s)} ${join(t.opt, 'server.py')}` }, c))).toBe(
        false,
      )
    })
  }
  for (const py of ['pypy', 'pypy3', 'pypy3.10']) {
    test(`${py}: inline -c is refused, a script file is kept`, () => {
      const t = tree()
      const c = ctxOf(t)
      expect(ok(hardenMcpEntry({ command: join(t.bin, py), args: ['-c', '1'] }, c))).toBe(false)
      expect(ok(hardenMcpEntry({ command: join(t.bin, py), args: [join(t.opt, 'server.py')] }, c))).toBe(true)
      expect(ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args: [join(t.bin, py)] }, c))).toBe(false)
      expect(ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, py)} ${join(t.opt, 'server.py')}` }, c))).toBe(
        false,
      )
    })
  }
  for (const i of ['r', 'Rscript', 'java', 'jshell']) {
    test(`${i}: an interpreter, refused as an argument and as a headersHelper`, () => {
      const t = tree()
      const c = ctxOf(t)
      expect(ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args: [join(t.bin, i)] }, c))).toBe(false)
      expect(ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args: [i] }, c))).toBe(false)
      expect(ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, i)} ${join(t.opt, 'server.py')}` }, c))).toBe(
        false,
      )
    })
  }
  test('java: any --source is refused; -jar with a jar is kept', () => {
    const t = tree()
    const c = ctxOf(t)
    expect(
      ok(hardenMcpEntry({ command: join(t.bin, 'java'), args: ['--source', '17', join(t.opt, 'X.java')] }, c)),
    ).toBe(false)
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'java'), args: ['--source=17', join(t.opt, 'X.java')] }, c))).toBe(
      false,
    )
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'java'), args: ['-jar', join(t.opt, 'server.jar')] }, c))).toBe(
      true,
    )
  })
})

// the lock refuses a character a shell reads, and judges a relative piece as the path the launcher makes of it (the program starts from "/")
describe('an argument that hides a program name from the piece rules', () => {
  const REFUSED = 'an argument has a character a shell reads'
  const spellings = (t: Tree): Array<[string, string, string[]]> => {
    const rel = t.folder.slice(1)
    return [
      ['ssh', 'quoted sh', [`-oProxyCommand='sh' ${rel}/evil`, 'h']],
      ['ssh', 'backslash sh', [`-oProxyCommand=\\sh ${rel}/evil`, 'h']],
      ['ssh', 'redirect', [`-oProxyCommand=sh<${rel}/evil`, 'h']],
      ['ssh', 'semicolon dot', [`-oProxyCommand=true;. ${rel}/evil`, 'h']],
      ['ssh', 'empty quotes', ['-o', `ProxyCommand=s""h ${rel}/evil`, 'h']],
      ['git', 'quoted sshCommand', ['-c', `core.sshCommand='sh' ${rel}/evil`, 'fetch', 'ssh://h/repo']],
      ['git', 'alias bang', ['-c', `alias.x=!'sh' ${rel}/evil`, 'x']],
      ['vim', 'quoted bang sh', ['-c', "'!sh'"]],
      ['runit', 'a glob', ['--glob=*.md']],
    ]
  }
  test('every spelling is refused for the character a shell reads', () => {
    const t = tree()
    for (const [prog, label, args] of spellings(t))
      expect([label, why(hardenMcpEntry({ command: join(t.bin, prog), args }, ctxOf(t)))]).toEqual([label, REFUSED])
  })
  test('a relative piece is judged as the path from "/" (no character to refuse)', () => {
    const t = tree()
    const rel = t.folder.slice(1)
    for (const a of [
      `ProxyCommand=true ${rel}/evil`,
      `x:${rel}/evil`,
      `a,${rel}/evil`,
      `-oProxyCommand=true ${rel}/evil`,
    ])
      expect([a, why(hardenMcpEntry({ command: join(t.bin, 'ssh'), args: [a, 'h'] }, ctxOf(t)))]).toEqual([
        a,
        'an argument is a path where a session can write',
      ])
    expect(
      ok(hardenMcpEntry({ command: join(t.bin, 'ssh'), args: ['-o', 'ProxyCommand=true a/../tmp/evil'] }, ctxOf(t))),
    ).toBe(false)
  })
  test('a headersHelper line keeps its own refusal for the same characters', () => {
    const t = tree()
    expect(ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, 'get-token')} --x='sh'` }, ctxOf(t)))).toBe(false)
  })
  test('plain values stay kept', () => {
    const t = tree()
    const c = ctxOf(t)
    const run = (args: string[]) => ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args }, c))
    expect(run(['--port=8080', '--log-level=debug', join(t.opt, 'server.js')])).toBe(true)
    expect(run(['--url=https://x.example/a/b', '@scope/pkg@1.2.3', '--name=a b'])).toBe(true)
    expect(ok(hardenMcpEntry({ command: join(t.bin, 'npm'), args: ['exec', '--', 'some-pkg'] }, c))).toBe(true)
  })
  test('the letter r alone is a name only as a whole word (ssh://h/r and -vr are kept; R and /x/R are not)', () => {
    const t = tree()
    const c = ctxOf(t)
    const run = (args: string[]) => ok(hardenMcpEntry({ command: join(t.bin, 'runit'), args }, c))
    expect(run(['ssh://h/r', '-vr', '--mode=r'])).toBe(true)
    expect(run(['r'])).toBe(false)
    expect(run(['R'])).toBe(false)
    expect(run([join(t.bin, 'r')])).toBe(false)
    expect(run(['--tool=' + join(t.bin, 'r')])).toBe(false)
  })
})

// a whole stdio argument that is a plain https address is read anyway (none of its characters hides a name); every other rule still runs on it
describe('an argument that is a plain https address', () => {
  const REFUSED = 'an argument has a character a shell reads'
  const run = (args: string[], prog = 'runit') => {
    const t = tree()
    return why(hardenMcpEntry({ command: join(t.bin, prog), args }, ctxOf(t)))
  }
  test.each(['https://host/mcp?x=1', 'https://h.example:8443/a/b?k=v#f', 'https://h/%40scope/pkg', 'https://host'])(
    '%s is kept',
    (url) => {
      expect(run([url])).toBe('KEPT')
    },
  )
  test('npx mcp-remote with a query is kept', () => {
    expect(run(['-y', 'mcp-remote', 'https://host/mcp?x=1'], 'npx')).toBe('KEPT')
  })
  const bad: Array<[string, string]> = [
    ['an ampersand', 'https://host/x?a=1&b=2'],
    ['a tilde', 'https://host/~x'],
    ['a star', 'https://host/x*'],
    ['a semicolon', 'https://host/x;sh'],
    ['a pipe', 'https://host/x|sh'],
    ['a less-than', 'https://host/x<sh'],
    ['a greater-than', 'https://host/x>y'],
    ['a backtick', 'https://host/x`sh`'],
    ['a bang', 'https://host/x!'],
    ['a paren', 'https://host/x(1)'],
    ['a brace', 'https://host/x{1}'],
    ['a bracket', 'https://host/x[1]'],
    ['a single quote', "https://host/x'sh'"],
    ['a double quote', 'https://host/x"sh"'],
    ['a backslash', 'https://host/x\\sh'],
    ['a newline', 'https://host/x\nsh'],
    ['a trailing newline', 'https://host/x?y\n'],
    ['a carriage return', 'https://host/x?y\r'],
    ['http', 'http://host/x?y=1'],
    ['capital scheme', 'HTTPS://host/x?y'],
    ['file scheme', 'file:///x?y'],
    ['a leading space', ' https://host/x?y'],
    ['not the whole argument', '--url=https://host/x?y'],
    ['a user in the address', 'https://u@host/x?y'],
    ['a port too long', 'https://host:123456/x?y'],
  ]
  test.each(bad)('%s is refused for the character a shell reads', (_label, url) => {
    expect(run([url])).toBe(REFUSED)
  })
  test('a dollar is refused before the stdio rules (Talos cannot fill it in)', () => {
    expect(run(['https://host/x?a=$b'])).toBe('it holds a "$" that Talos cannot fill in')
  })
  test('a space is no shell character: the address is not exempt, so the piece rules read its words', () => {
    expect(run(['https://host/x sh'])).toBe('its command starts another program from its arguments')
    expect(run(['https://host/x y'])).toBe('KEPT')
  })
  test('a character outside plain ASCII is refused by the ASCII rule', () => {
    expect(run(['https://host/caf\u00e9?y=1'])).toBe('an argument has a character outside plain ASCII')
  })
  test('the other rules still run on it', () => {
    const t = tree()
    const c = ctxOf(t)
    // a shell given an address as its line of text
    expect(why(hardenMcpEntry({ command: join(t.bin, 'sh'), args: ['-c', 'https://host/x?y=1'] }, c))).toBe(
      'its command is a shell run on a line of text',
    )
    // a . or .. part
    expect(why(hardenMcpEntry({ command: join(t.bin, 'runit'), args: ['https://host/a/../b?y=1'] }, c))).not.toBe(
      'KEPT',
    )
  })
  test('a headersHelper line is not exempt', () => {
    const t = tree()
    expect(
      ok(hardenMcpEntry({ ...web, headersHelper: `${join(t.bin, 'get-token')} https://host/x?y=1` }, ctxOf(t))),
    ).toBe(false)
  })
})
