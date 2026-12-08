// `talos-app repair-agent-folder <dir> [--json] [--yes]`: an agent folder left by an older Talos works with this install.
// The folder here has what the beta user's had: a talos-app server whose bun and clone are gone, a launch script that names an
// old clone, pid files of dead programs, and the owner's own files and server, which must stay as they were.

import { beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { t } from '@talos-app/testkit'
import { type CliIO, runCli } from '../src/cli-main.ts'
import { loadEnv } from '../src/config.ts'
import { clearPidFiles, entryProblem, repairAgentFolder, stalePidFiles } from '../src/repair-agent-folder.ts'
import { tmp } from './apps/helpers.ts'

// A repair verifies the server by starting the CLI, which can take several seconds on the bridge test lane.
setDefaultTimeout(t(30_000))

const REPO = resolve(import.meta.dir, '..', '..', '..')
const DEAD = 4_000_000 // far above any live pid here
const OLD_CLONE = '/home/alex/old-talos-clone'

function tree(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name
    if (statSync(join(dir, r)).isDirectory()) Object.assign(out, tree(dir, r))
    else
      out[r] = createHash('sha256')
        .update(readFileSync(join(dir, r)))
        .digest('hex')
  }
  return out
}

type Folder = { dir: string; home: string; userHome: string }
function oldFolder(): Folder {
  const dir = tmp('repair-agent-')
  const home = tmp('repair-home-')
  const userHome = tmp('repair-user-')
  mkdirSync(join(dir, 'hooks'))
  writeFileSync(join(dir, 'hooks', 'session-start.py'), '# old kit hook\n')
  mkdirSync(join(dir, '.claude'))
  writeFileSync(join(dir, 'CLAUDE.md'), '# my agent\nmy own rule\n')
  writeFileSync(join(dir, 'VERSION'), '1.1.0\n')
  writeFileSync(join(dir, '.claude', 'settings.json'), '{\n  "permissions": { "allow": ["Bash(my-own-tool:*)"] }\n}\n')
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'my-own-server': { command: 'my-server', args: ['--x'], env: { A: '1' } },
        'talos-app': {
          command: '/home/alex/.bun/bin/bun-gone',
          args: [
            '--no-env-file',
            `--config=${OLD_CLONE}/apps/bridge/bunfig.toml`,
            `${OLD_CLONE}/apps/bridge/src/server.ts`,
          ],
          env: { TALOS_APP_HOME: home, KEEP_ME: 'yes' },
        },
      },
    }),
  )
  writeFileSync(
    join(dir, 'start-talos.sh'),
    `#!/usr/bin/env bash\n# Written by the Talos install.sh. Re-run ./install.sh to refresh it; delete it any time.\n# talos-clone: ${OLD_CLONE}\n# Starts the agent.\nexec bun --no-env-file run ${OLD_CLONE}/apps/bridge/src/cli.ts start --agent-dir ${dir} -- --plugin-dir ${OLD_CLONE}/plugins/talos-app-mod "$@"\n`,
  )
  writeFileSync(join(home, 'bridge.pid'), JSON.stringify({ pid: DEAD, started_at: 'x', instance: 'y' }))
  writeFileSync(join(home, 'bot.pid'), `${DEAD}\n`)
  return { dir, home, userHome }
}
const envFor = (f: Folder) => loadEnv({ TALOS_APP_HOME: f.home, PATH: process.env.PATH, HOME: f.userHome })
const deps = (f: Folder) => ({ userHome: f.userHome, kitHome: join(f.userHome, 'no-kit') })

describe('repair-agent-folder on a folder an older Talos left', () => {
  it('without --yes it only says what it would change and exits 10; the folder is untouched', () => {
    const f = oldFolder()
    const before = tree(f.dir)
    const pids = readdirSync(f.home).sort()
    const { result, code } = repairAgentFolder(envFor(f), f.dir, false, deps(f))
    expect(code).toBe(10)
    expect(result.needs_consent).toBe(true)
    expect(result.changed).toEqual([])
    expect(result.would_change.length).toBeGreaterThanOrEqual(3)
    expect(result.why).toContain('Run again with --yes')
    expect(tree(f.dir)).toEqual(before)
    expect(readdirSync(f.home).sort()).toEqual(pids)
  })

  it('--yes points .mcp.json and the launch script here, clears dead pid files, adds the kit hooks, keeps the owner files, and verifies', () => {
    const f = oldFolder()
    const before = tree(f.dir)
    const mcpBefore = JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8'))
    const { result, code } = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(result.why).not.toContain('Run it again')
    expect(code).toBe(0)
    expect(result.ok).toBe(true)
    expect(result.verified).toBe(true)
    const mcp = JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8'))
    expect(mcp.mcpServers['my-own-server']).toEqual(mcpBefore.mcpServers['my-own-server'])
    const entry = mcp.mcpServers['talos-app']
    expect(entry.args).toEqual([
      '--no-env-file',
      `--config=${REPO}/apps/bridge/bunfig.toml`,
      `${REPO}/apps/bridge/src/server.ts`,
    ])
    expect(entry.env.KEEP_ME).toBe('yes')
    expect(existsSync(entry.command)).toBe(true)
    const launch = readFileSync(join(f.dir, 'start-talos.sh'), 'utf8')
    expect(launch).toContain(`# talos-clone: ${REPO}\n`)
    expect(launch).not.toContain(OLD_CLONE)
    expect(readdirSync(f.dir).filter((n) => n.startsWith('start-talos.sh.bak-'))).toHaveLength(1)
    expect(existsSync(join(f.home, 'bridge.pid'))).toBe(false)
    expect(existsSync(join(f.home, 'bot.pid'))).toBe(false)
    const hooks = JSON.parse(readFileSync(join(f.dir, '.claude', 'settings.json'), 'utf8'))
    expect(hooks.permissions.allow).toEqual(['Bash(my-own-tool:*)'])
    expect(Object.keys(hooks.hooks ?? {}).length).toBeGreaterThan(0)
    // the owner's files are byte for byte what they were
    const after = tree(f.dir)
    for (const k of ['CLAUDE.md', 'VERSION']) expect(after[k]).toBe(before[k])
  })

  describe('after a successful repair', () => {
    let f: Folder
    beforeEach(() => {
      f = oldFolder()
      const first = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(first.code, first.result.why).toBe(0)
    })

    it('a second run changes nothing and exits 0', () => {
      const settled = tree(f.dir)
      const again = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(again.code, again.result.why).toBe(0)
      expect(again.result.changed).toEqual([])
      expect(again.result.verified).toBe(true)
      expect(tree(f.dir)).toEqual(settled)
    })

    it('a dry run of the repaired folder has nothing to change', () => {
      const dry = repairAgentFolder(envFor(f), f.dir, false, deps(f))
      expect(dry.code, dry.result.why).toBe(0)
      expect(dry.result.would_change).toEqual([])
    })
  })

  it('a pid file of a live program stays; a bridge.pid that is not that bridge goes', () => {
    const dir = tmp('repair-pids-')
    writeFileSync(join(dir, 'bot.pid'), `${process.pid}\n`)
    writeFileSync(
      join(dir, 'bridge.pid'),
      JSON.stringify({ pid: process.pid, started_at: 'not-its-start', instance: 'i' }),
    )
    expect(stalePidFiles([dir], (p) => p === process.pid)).toEqual([])
    // a live process under the number is never judged: a recycled pid stays, the next owner of the file decides
    expect(stalePidFiles([dir])).toEqual([])
    writeFileSync(join(dir, 'bot.pid'), `${DEAD}\n`)
    expect(stalePidFiles([dir]).map((p) => p.path.split('/').pop())).toEqual(['bot.pid'])
  })

  it('a pid file a program rewrote after it was read is not removed; TELEGRAM_STATE_DIR is where bot.pid is looked for', () => {
    const dir = tmp('repair-pids2-')
    writeFileSync(join(dir, 'bot.pid'), `${DEAD}\n`)
    const stale = stalePidFiles([dir])
    writeFileSync(join(dir, 'bot.pid'), `${process.pid}\n`) // a new bot started meanwhile
    clearPidFiles(stale)
    expect(readFileSync(join(dir, 'bot.pid'), 'utf8')).toBe(`${process.pid}\n`)
    const f = oldFolder()
    const tg = tmp('repair-tg-')
    writeFileSync(join(tg, 'bot.pid'), `${DEAD}\n`)
    const r = repairAgentFolder(envFor(f), f.dir, true, { ...deps(f), telegramStateDir: tg })
    expect(r.code, r.result.why).toBe(0)
    expect(existsSync(join(tg, 'bot.pid'))).toBe(false)
  })

  it('a talos-app server whose command is gone is not verified, and says which program is missing', () => {
    const f = oldFolder()
    expect(entryProblem(f.dir)).toContain('is not there')
    const none = tmp('repair-none-')
    expect(entryProblem(none)).toContain('has no talos-app server')
  })

  it('an .mcp.json that is not JSON is refused with exit 1 and nothing changes', () => {
    const f = oldFolder()
    writeFileSync(join(f.dir, '.mcp.json'), '{ not json')
    const before = tree(f.dir)
    const { result, code } = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(code).toBe(1)
    expect(result.ok).toBe(false)
    expect(result.why).toContain('Nothing was changed')
    expect(tree(f.dir)).toEqual(before)
  })

  it('the command works from the CLI: --json prints one object, exit 10 then 0', async () => {
    const f = oldFolder()
    const saved = process.env.HOME
    process.env.HOME = f.userHome
    try {
      const run = async (argv: string[]) => {
        const out: string[] = []
        const io: CliIO = {
          isTerminal: false,
          out: (l) => void out.push(l),
          err: (l) => void out.push(l),
          prompt: async () => 'n',
          sleep: async () => {},
          now: () => Date.now(),
        }
        const code = await runCli(argv, io, { TALOS_APP_HOME: f.home, PATH: process.env.PATH, HOME: f.userHome })
        return { code, out: out.join('\n') }
      }
      const dry = await run(['repair-agent-folder', f.dir, '--json'])
      expect(dry.code).toBe(10)
      expect(JSON.parse(dry.out).needs_consent).toBe(true)
      const done = await run(['repair-agent-folder', f.dir, '--json', '--yes'])
      expect(done.code).toBe(0)
      const j = JSON.parse(done.out)
      expect(j.ok).toBe(true)
      expect(j.verified).toBe(true)
      expect(j.changed.length).toBeGreaterThan(0)
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
    }
  })
})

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

function fakeBun(version: string, exit = 0): string {
  const bin = tmp('repair-fakebun-')
  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit ${exit}; fi\necho "cannot run the clone" >&2\nexit 1\n`,
  )
  chmodSync(join(bin, 'bun'), 0o755)
  return bin
}

describe('verified:true means the entry launches', () => {
  it('an old bun first on the PATH is not written into the entry: the running bun is, and the entry starts', async () => {
    const f = oldFolder()
    const stale = fakeBun('1.0.0')
    await withEnv({ PATH: `${stale}:${process.env.PATH}` }, () => {
      const { result, code } = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(code, result.why).toBe(0)
      expect(result.verified).toBe(true)
    })
    const cmd = JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8')).mcpServers['talos-app'].command
    expect(cmd).not.toBe(join(stale, 'bun'))
    expect(existsSync(cmd)).toBe(true)
  })

  it('an entry whose bun is too old, or does not start, is not verified, and the line says which', () => {
    const f = oldFolder()
    const writeEntry = (bun: string) => {
      const mcp = JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8'))
      mcp.mcpServers['talos-app'] = {
        command: bun,
        args: ['--no-env-file', `--config=${REPO}/apps/bridge/bunfig.toml`, `${REPO}/apps/bridge/src/server.ts`],
      }
      writeFileSync(join(f.dir, '.mcp.json'), JSON.stringify(mcp))
    }
    writeEntry(join(fakeBun('1.0.0'), 'bun'))
    expect(entryProblem(f.dir, f.userHome)).toContain('older than')
    writeEntry(join(fakeBun('1.9.0', 3), 'bun'))
    expect(entryProblem(f.dir, f.userHome)).toContain('does not start')
    // a bun that answers --version but cannot run the clone
    writeEntry(join(fakeBun('1.9.0', 0), 'bun'))
    expect(entryProblem(f.dir, f.userHome)).toContain('does not start')
  })

  it('a bare command is looked up on the entry PATH or the one Claude Code uses, never on the repair PATH', async () => {
    const f = oldFolder()
    const mcp = JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8'))
    mcp.mcpServers['talos-app'].command = 'bun'
    mcp.mcpServers['talos-app'].env = { PATH: tmp('repair-emptypath-') }
    writeFileSync(join(f.dir, '.mcp.json'), JSON.stringify(mcp))
    const bin = fakeBun('1.9.0')
    await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => {
      expect(entryProblem(f.dir, f.userHome)).toContain('that program is not there')
    })
  })
})

describe('an agent session cannot reach it', () => {
  it('refuses under CLAUDECODE and under a worker nonce, and changes nothing', async () => {
    const f = oldFolder()
    const before = tree(f.dir)
    for (const v of [{ CLAUDECODE: '1' }, { TALOS_APP_WORKER_NONCE: 'n' }]) {
      const err: string[] = []
      const io: CliIO = {
        isTerminal: false,
        out: () => {},
        err: (l) => void err.push(l),
        prompt: async () => 'n',
        sleep: async () => {},
        now: () => Date.now(),
      }
      const code = await runCli(['repair-agent-folder', f.dir, '--yes'], io, {
        TALOS_APP_HOME: f.home,
        PATH: process.env.PATH,
        ...v,
      })
      expect(code).toBe(1)
      expect(err.join('\n')).toContain('never from an agent session')
    }
    expect(tree(f.dir)).toEqual(before)
  })

  it('is app-only in the command table', async () => {
    const { appOnly, terminalOnly, COMMANDS } = await import('../src/talos.ts')
    expect(appOnly(['repair-agent-folder', 'x'])).toBe('repair-agent-folder')
    expect(terminalOnly(['repair-agent-folder'])).toBeUndefined()
    expect(COMMANDS.find((c) => c.name === 'repair-agent-folder')?.who).toBe('internal')
  })
})

describe('only what is Talos', () => {
  it('registers only hooks whose script is in the folder (an old hooks/ without pre-tool-guard.py gets none for it)', () => {
    const dir = tmp('repair-hooks-')
    const home = tmp('repair-hooks-home-')
    mkdirSync(join(dir, 'hooks'))
    mkdirSync(join(dir, '.claude'))
    writeFileSync(join(dir, 'hooks', 'session-start.py'), '# old\n')
    writeFileSync(join(dir, '.claude', 'settings.json'), '{"hooks":{}}\n')
    const env = loadEnv({ TALOS_APP_HOME: home, PATH: process.env.PATH })
    const r = repairAgentFolder(env, dir, true, { userHome: home, kitHome: join(home, 'none') })
    expect(r.code, r.result.why).toBe(0)
    const settings = readFileSync(join(dir, '.claude', 'settings.json'), 'utf8')
    expect(settings).toContain('session-start.py')
    expect(settings).not.toContain('pre-tool-guard')
    const scripts = [...settings.matchAll(/hooks\/([\w.-]+\.(?:py|sh))/g)].map((m) => m[1] as string)
    for (const s of scripts) expect(existsSync(join(dir, 'hooks', s)), s).toBe(true)
  })

  describe('repairing an owner-edited launch script', () => {
    let f: Folder
    let sp: string
    let mine: string
    beforeEach(() => {
      f = oldFolder()
      sp = join(f.dir, 'start-talos.sh')
      mine = `${readFileSync(sp, 'utf8').replace('"$@"', '--model opus "$@"')}export FOO=1 # mine\n`
      writeFileSync(sp, mine)
      const first = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(first.code, first.result.why).toBe(0)
    })

    it('start-talos.sh: only the old clone path changes (owner edits stay), no half-written copy, a backup each time', () => {
      const after = readFileSync(sp, 'utf8')
      const noGuard = after.replace(/# talos-app guard[\s\S]*?\nfi\n/, '')
      expect(noGuard).toBe(mine.replaceAll(OLD_CLONE, REPO))
      expect(after).toContain('--model opus "$@"')
      expect(after).toContain('export FOO=1 # mine')
      expect(readdirSync(f.dir).filter((n) => n.includes('.tmp-'))).toEqual([])
      // stale it again and repair again: a second backup under its own name
      writeFileSync(sp, mine)
      const again = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(again.code, again.result.why).toBe(0)
      expect(readdirSync(f.dir).filter((n) => n.startsWith('start-talos.sh.bak-'))).toHaveLength(2)
    })
  })

  it('start-talos.sh: a clone path with a space is written back the way printf %q quotes it', () => {
    const f = oldFolder()
    const old = '/home/alex/old clone'
    writeFileSync(
      join(f.dir, 'start-talos.sh'),
      `#!/usr/bin/env bash\n# Written by the Talos install.sh. Re-run ./install.sh to refresh it; delete it any time.\n# talos-clone: ${old}\nexec bun --no-env-file run /home/alex/old\\ clone/apps/bridge/src/cli.ts start --agent-dir ${f.dir} -- --plugin-dir /home/alex/old\\ clone/plugins/talos-app-mod "$@"\n`,
    )
    const repair = repairAgentFolder(envFor(f), f.dir, true, deps(f))
    expect(repair.code, repair.result.why).toBe(0)
    const after = readFileSync(join(f.dir, 'start-talos.sh'), 'utf8')
    expect(after).not.toContain('old clone')
    expect(after).toContain(
      `run ${REPO}/apps/bridge/src/cli.ts start --agent-dir ${f.dir} -- --plugin-dir ${REPO}/plugins/talos-app-mod "$@"`,
    )
  })

  it('--no-layout leaves the plugin move out of the plan; without it the plan names it (a release is installed)', () => {
    const f = oldFolder()
    writeFileSync(join(f.dir, '.talos-version'), 'version=1.2.0\n')
    const kitHome = tmp('repair-kithome-')
    mkdirSync(join(kitHome, 'current', 'talos-kit', 'hooks'), { recursive: true })
    const a = repairAgentFolder(envFor(f), f.dir, false, { ...deps(f), kitHome })
    expect(a.result.would_change.join('|')).toContain('plugin layout')
    const b = repairAgentFolder(envFor(f), f.dir, false, { ...deps(f), kitHome, noLayout: true })
    expect(b.result.would_change.join('|')).not.toContain('plugin layout')
  })
})
