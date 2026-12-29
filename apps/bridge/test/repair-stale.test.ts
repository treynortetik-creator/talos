import { dlopen, FFIType } from 'bun:ffi'
import { describe, expect, it } from 'bun:test'
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { t } from '@talos-app/testkit'
import { runCli } from '../src/cli-main.ts'
import { loadEnv } from '../src/config.ts'
import { fdPathSeams } from '../src/fd-path.ts'
import { hookCommand } from '../src/guards/install.ts'
import { installMcp, mcpEntry, mcpProtectedRoots } from '../src/mcp-config.ts'
import { repairAgentFolder, stalePidFiles } from '../src/repair-agent-folder.ts'
import {
  backupChecked,
  backupFileChecked,
  closeChecked,
  isProblem,
  openChecked,
  safeSeams,
  writeThrough,
} from '../src/safe-settings.ts'
import { redactCommand, removeStaleHooks, staleHooks } from '../src/stale-hooks.ts'
import { tmp } from './apps/helpers.ts'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const OLD_CLONE = '/home/alex/gone/talos-app'
const DEAD = 4_000_000 // far above any live pid here

const staleGuard = hookCommand(
  '/home/alex/gone/bin/bun',
  OLD_CLONE,
  '/home/alex/.config/talos/app/guards/guards.json',
  'abc123',
)
// a second guard hook of an old install (another bun and hash), for settings.local.json
const goneTalos = hookCommand(
  '/home/alex/gone2/bin/bun',
  OLD_CLONE,
  '/home/alex/.config/talos/app/guards/guards.json',
  'def456',
)
const GOOD = 'python3 "$CLAUDE_PROJECT_DIR/hooks/session-start.py"'
const OWNER_ECHO = 'echo "my own hook"'

const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> => {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

type Folder = { dir: string; home: string; userHome: string }
function folder(): Folder {
  const dir = tmp('stale-agent-')
  const home = tmp('stale-home-')
  const userHome = tmp('stale-user-')
  mkdirSync(join(dir, 'hooks'))
  mkdirSync(join(dir, '.claude'))
  writeFileSync(join(dir, 'hooks', 'session-start.py'), '# kit hook\n')
  const settings = {
    permissions: { allow: ['Bash(my-own-tool:*)'] },
    hooks: {
      PreToolUse: [
        { matcher: 'Bash|Write|Edit', hooks: [{ type: 'command', command: staleGuard }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: OWNER_ECHO }] },
      ],
      SessionStart: [{ hooks: [{ type: 'command', command: GOOD }] }],
    },
  }
  writeFileSync(join(dir, '.claude', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`)
  writeFileSync(
    join(dir, '.claude', 'settings.local.json'),
    `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: goneTalos }] }] }, theme: 'dark' }, null, 2)}\n`,
  )
  return { dir, home, userHome }
}
const envFor = (f: Folder) => loadEnv({ TALOS_APP_HOME: f.home, PATH: process.env.PATH, HOME: f.userHome })
const deps = (f: Folder) => ({ userHome: f.userHome, kitHome: join(f.userHome, 'none') })

it(
  'repair lists them in stale_hooks without --yes (exit 10, nothing written), and --yes removes only them, with a .bak each',
  () => {
    const f = folder()
    const before = {
      a: readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8'),
      b: readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8'),
    }
    const dry = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    expect(dry.code).toBe(10)
    expect(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8')).toBe(before.a)
    expect(readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8')).toBe(before.b)

    const done = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(done.code, done.result.why).toBe(0)
    const s = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8'))
    expect(s.permissions).toEqual({ allow: ['Bash(my-own-tool:*)'] })
    const commands = Object.values(s.hooks as Record<string, { hooks: { command: string }[] }[]>)
      .flat()
      .flatMap((g) => g.hooks.map((h) => h.command))
    expect(commands).not.toContain(staleGuard)
    expect(commands).toContain(OWNER_ECHO)
    expect(commands).toContain(GOOD)
    const local = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.local.json'), 'utf8'))
    expect(local.theme).toBe('dark')
    expect(local.hooks).toEqual({})
    const baks = readdirSync(join(f.dir, '.claude')).filter((n) => n.includes('.bak-'))
    expect(baks).toHaveLength(2)
    expect(
      readFileSync(join(f.dir, '.claude', baks.find((n) => n.startsWith('settings.json')) as string), 'utf8'),
    ).toBe(before.a)
  },
  t(60_000),
)

it('a settings file that is a link is written through the link; the link stays, the backup holds the target content', () => {
  const f = folder()
  const dot = tmp('stale-dotfiles-')
  const target = join(dot, 'local.json')
  const content = `${JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: staleGuard }] }] } }, null, 2)}\n`
  writeFileSync(target, content)
  rmSync(join(f.dir, '.claude', 'settings.local.json'))
  symlinkSync(target, join(f.dir, '.claude', 'settings.local.json'))
  const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
  expect(r.code, r.result.why).toBe(0)
  expect(lstatSync(join(f.dir, '.claude', 'settings.local.json')).isSymbolicLink()).toBe(true)
  const after = JSON.parse(readFileSync(target, 'utf8'))
  expect(after.permissions).toEqual({ allow: ['Bash(ls:*)'] })
  expect(after.hooks).toEqual({})
  // the copy is kept beside the real file (the link's target), never by a path that a link could move
  const bak = readdirSync(dot).find((n) => n.startsWith('local.json.bak-')) as string
  expect(readFileSync(join(dot, bak), 'utf8')).toBe(content)
})

it('a .claude that links into the Talos home or the Claude config folder is never written: hooks listed removable:false, the kit merge refuses too, no .bak there', async () => {
  for (const into of ['talos-home', 'claude-config']) {
    const f = folder()
    const target = into === 'talos-home' ? join(f.home, 'somewhere') : tmp('stale-claudecfg-')
    mkdirSync(target, { recursive: true })
    const text = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: staleGuard }] }] } }, null, 2)}\n`
    writeFileSync(join(target, 'settings.json'), text)
    rmSync(join(f.dir, '.claude'), { recursive: true })
    symlinkSync(target, join(f.dir, '.claude'))
    await withEnv({ CLAUDE_CONFIG_DIR: into === 'claude-config' ? target : undefined }, () => {
      const found = staleHooks(f.dir, f.home)
      expect(found, into).toHaveLength(1)
      expect(found[0]?.removable).toBe(false)
      const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(r.code, r.result.why).toBe(0)
      expect(readFileSync(join(target, 'settings.json'), 'utf8')).toBe(text)
      expect(readdirSync(target).filter((n) => n.includes('.bak-'))).toEqual([])
      // handed the hook anyway, the removal still refuses to write there
      expect(() =>
        removeStaleHooks(
          f.dir,
          found.map((h) => ({ ...h, removable: true })),
          f.home,
        ),
      ).toThrow('never writes')
    })
  }
})

describe('R1-2: only the exact commands Talos wrote are removed', () => {
  const gone = '/home/alex/gone/talos-app/apps/bridge/src/cli.ts'
  const probes = [
    `[ -f ${gone} ] && echo yes || echo no`,
    `echo "restart: ${gone}"`,
    `mytool --config ${gone} --flag`,
    'f="$CLAUDE_PROJECT_DIR/hooks/mine.py"; [ -f "$f" ] || exit 0; python3 "$f"',
    `${staleGuard} # my edit`,
    `echo before; ${staleGuard}`,
  ]

  it('the repair leaves every one of them in the file', () => {
    const f = folder()
    writeFileSync(
      join(f.dir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: probes.map((c) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: c }] })) },
      }),
    )
    rmSync(join(f.dir, '.claude', 'settings.local.json'))
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code, r.result.why).toBe(0)
    const text = readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8')
    for (const c of probes) expect(text, c).toContain(JSON.stringify(c).slice(1, -1))
  })
})

it('an unparseable pid file is never deleted, even when it names a live process; a readable dead one is', () => {
  const dir = tmp('stale-pids-')
  writeFileSync(join(dir, 'bot.pid'), `{"pid":"${process.pid}"}`)
  writeFileSync(join(dir, 'bridge.pid'), 'garbage')
  expect(stalePidFiles([dir], () => false)).toEqual([])
  writeFileSync(join(dir, 'bot.pid'), `${DEAD}\n`)
  expect(stalePidFiles([dir], () => false).map((p) => p.path.split('/').pop())).toEqual(['bot.pid'])
})

describe('R2-2 and R2-3: a link that flips, and a backup that follows a link', () => {
  describe('R5-5: tests that go red when the check they name is removed', () => {
    const mcpEntryNow = () => mcpEntry(join(REPO, 'apps', 'bridge'), '/home/alex/.config/talos/app')

    it('a .mcp.json another program saved between the read and the write is not overwritten (the read state is handed to the write)', () => {
      const f = folder()
      const file = join(f.dir, '.mcp.json')
      writeFileSync(file, '{"mcpServers":{}}\n')
      const theirs = '{"mcpServers":{"theirs":{"command":"y"}},"added":"by another program"}\n'
      safeSeams.beforeDirOpen = () => {
        safeSeams.beforeDirOpen = undefined
        writeFileSync(file, theirs)
      }
      try {
        expect(() => installMcp(f.dir, mcpEntryNow(), false, mcpProtectedRoots(f.home))).toThrow(
          'changed by another program',
        )
      } finally {
        safeSeams.beforeDirOpen = undefined
      }
      expect(readFileSync(file, 'utf8')).toBe(theirs)
    })
  })

  it('a backup is never made from a link that leads into the Talos home: the secret does not land in the agent folder', () => {
    const f = folder()
    const secret = join(f.home, 'secrets')
    writeFileSync(secret, 'sk' + '-live-0123456789secret\n')
    const mcp = join(f.dir, '.mcp.json')
    symlinkSync(secret, mcp)
    expect(() => backupFileChecked(mcp, mcpProtectedRoots(f.home))).toThrow('not a .json file')
    rmSync(mcp)
    writeFileSync(join(f.home, 'secrets.json'), 'sk' + '-live-0123456789secret\n')
    symlinkSync(join(f.home, 'secrets.json'), mcp)
    expect(() => backupFileChecked(mcp, mcpProtectedRoots(f.home))).toThrow('never writes')
    expect(readdirSync(f.dir).filter((n) => n.startsWith('.mcp.json.bak-'))).toEqual([])
    // and through the repair as a whole: refused, nothing copied
    const r = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(r.code).toBe(1)
    for (const n of readdirSync(f.dir))
      if (n.includes('.bak-')) expect(readFileSync(join(f.dir, n), 'utf8')).not.toContain('sk-live')
    // a harmless link is copied from the descriptor
    const ok = tmp('stale-bak-')
    writeFileSync(join(ok, 'mcp.json'), '{"mcpServers":{}}\n')
    rmSync(mcp)
    symlinkSync(join(ok, 'mcp.json'), mcp)
    backupFileChecked(mcp, mcpProtectedRoots(f.home))
    const bak = readdirSync(ok).find((n) => n.startsWith('mcp.json.bak-')) as string
    expect(readFileSync(join(ok, bak), 'utf8')).toBe('{"mcpServers":{}}\n')
  })
})

it('a first word that is not a plain path hides the command: no quote parsing to leak through', () => {
  for (const [command, secret] of [
    ['PASSWORD="pa\\"ssw0rd-tail" /gone/bin/mysql', 'ssw0rd'],
    ['PASSWORD="pa\\"ssw0rd-tail" /gone/bin/mysql', 'tail'],
    ['TOKEN="abc"SECRETPART /gone/cmd', 'SECRETPART'],
    ['TOKEN="abc"SECRETPART /gone/cmd', 'abc'],
    ["'/gone/bin/my tool' --token sk-abcdef123456", 'sk-abcdef'],
    ['DATABASE_URL=postgres://u:pw7777@h/db psql', 'pw7777'],
    ['PGPASSWORD=$(cat ~/.pw) psql -h x', 'pw'],
    ['FOO=bar BAZ=qux run', 'qux'],
    ['/gone/sk-abcdefgh12/bin/tool --x', 'sk-abcdefgh12'],
  ] as [string, string][]) {
    const out = redactCommand(command)
    expect(out.includes(secret), `${command} -> ${out}`).toBe(false)
  }
})

describe('R3-1: where the open descriptor really is', () => {
  /** A folder `dir` with a settings.json, a protected folder with its own, and the roots for that Talos home. */
  function world() {
    const d = tmp('stale-fswap-')
    const home = tmp('stale-fswap-home-')
    const dir = join(d, 'dotclaude')
    mkdirSync(dir)
    writeFileSync(join(dir, 'settings.json'), '{"safe":true}\n')
    const prot = join(home, 'guards')
    mkdirSync(prot)
    writeFileSync(join(prot, 'settings.json'), '{"protected":true}\n')
    /** Swaps the folder for a link to the protected one: the file's name still resolves, to another place. */
    const swap = () => {
      renameSync(dir, `${dir}.away`)
      symlinkSync(prot, dir)
    }
    return { dir, prot, roots: mcpProtectedRoots(home), swap, file: join(dir, 'settings.json') }
  }
  const untouched = (w: ReturnType<typeof world>) => {
    expect(readFileSync(join(w.prot, 'settings.json'), 'utf8')).toBe('{"protected":true}\n')
    expect(readdirSync(w.prot)).toEqual(['settings.json'])
  }

  it('a FOLDER above the file swapped for a link to the Talos home between the resolve and the open is refused: the descriptor is somewhere else', () => {
    const w = world()
    const c = openChecked(w.file, w.roots, true, { afterResolve: w.swap })
    expect(isProblem(c)).toBe(true)
    // macOS refuses the link in the open itself (O_NOFOLLOW_ANY); elsewhere the descriptor is found to be in the Talos home
    expect((c as { problem: string }).problem).toMatch(
      process.platform === 'darwin'
        ? /could not be opened as the file that was checked/
        : /inside .*never writes|changed while it was being checked/,
    )
    untouched(w)
  })
})

it('a settings file that is a hard link to a protected file is not read, copied or merged', () => {
  const f = folder()
  const prot = join(f.home, 'prot.json')
  writeFileSync(prot, '{"hooks":{},"secret":"sk-live-hard"}\n')
  const mine = join(f.dir, '.claude', 'settings.json')
  rmSync(mine)
  linkSync(prot, mine)
  const roots = mcpProtectedRoots(f.home)
  for (const write of [false, true]) {
    const c = openChecked(mine, roots, write)
    expect(isProblem(c), `write ${write}`).toBe(true)
  }
  expect(() => backupFileChecked(mine, roots)).toThrow('more than one name')
  expect(
    readdirSync(f.dir)
      .concat(readdirSync(join(f.dir, '.claude')))
      .filter((n) => n.includes('.bak-')),
  ).toEqual([])
  repairAgentFolder(envFor(f), f.dir, true, deps(f))
  expect(readFileSync(prot, 'utf8')).toBe('{"hooks":{},"secret":"sk-live-hard"}\n')
})

describe('R4-7 and R4-8: refusing when it cannot tell, and not overwriting another program’s save', () => {
  const world = () => {
    const d = tmp('stale-seam-')
    const home = tmp('stale-seam-home-')
    const file = join(d, 'settings.json')
    writeFileSync(file, '{"a":1}\n')
    return { d, home, file, roots: mcpProtectedRoots(home) }
  }
  const reset = () => {
    fdPathSeams.failAll = false
    fdPathSeams.failNth = 0
    fdPathSeams.calls = 0
    safeSeams.beforeDirOpen = undefined
  }

  it('where the descriptor is cannot be had (lsof missing, slow or failing): nothing is opened for writing, copied or written', () => {
    const w = world()
    fdPathSeams.failAll = true
    try {
      const c = openChecked(w.file, w.roots, true)
      expect(isProblem(c)).toBe(true)
    } finally {
      reset()
    }
    expect(readFileSync(w.file, 'utf8')).toBe('{"a":1}\n')
    // opened fine, then the lookup fails when the new file is made: refused, nothing left behind
    const c2 = openChecked(w.file, w.roots, true)
    if (!c2 || isProblem(c2)) throw new Error('expected an open file')
    fdPathSeams.calls = 0
    fdPathSeams.failAll = true
    try {
      expect(() => writeThrough(c2, '{"b":2}\n')).toThrow()
      expect(() => backupChecked(w.file, c2)).toThrow()
    } finally {
      reset()
      closeChecked(c2)
    }
    expect(readFileSync(w.file, 'utf8')).toBe('{"a":1}\n')
    expect(readdirSync(w.d)).toEqual(['settings.json'])
  })
})

describe('R1-4: start refuses only while the app holds its lock', () => {
  const libc = process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6'
  /** Holds an exclusive flock on `path` as the app's supervisor does; returns the release. */
  function hold(path: string): () => void {
    writeFileSync(path, '')
    const fd = openSync(path, 'r+')
    const lib = dlopen(libc, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })
    expect(lib.symbols.flock(fd, 2 | 4)).toBe(0)
    return () => {
      lib.symbols.flock(fd, 8)
      closeSync(fd)
    }
  }
  const setup = (f: Folder) => {
    const d = join(f.userHome, 'Library', 'Application Support', 'Talos')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'desktop.json'), JSON.stringify({ v: 1, agent_dir: f.dir }))
    return join(d, 'desktop.json.agent.lock')
  }

  it('while the app holds its lock start refuses with the plain line, then starts after release', async () => {
    const f = folder()
    const err: string[] = []
    const start = () =>
      runCli(
        ['start', '--agent-dir', f.dir, '--no-kit', '--dry-run'],
        {
          isTerminal: false,
          out: () => {},
          err: (line) => void err.push(line),
          prompt: async () => 'n',
          sleep: async () => {},
          now: Date.now,
        },
        { TALOS_APP_HOME: f.home, PATH: process.env.PATH, HOME: f.userHome },
      )
    installMcp(f.dir, mcpEntry(join(REPO, 'apps', 'bridge'), f.home), false, mcpProtectedRoots(f.home))
    const release = hold(setup(f))
    try {
      expect(await start()).toBe(1)
      expect(err.join('\n')).toContain(
        `The Talos app is running the agent in ${f.dir}. Stop it from the app's menu first`,
      )
    } finally {
      release()
    }
    expect(await start(), err.join('\n')).toBe(0)
  })
})
