import { beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fakeProgram, t } from '@talos-app/testkit'
import { type CliIO, runCli } from '../src/cli-main.ts'
import { loadEnv } from '../src/config.ts'
import { repairAgentFolder } from '../src/repair-agent-folder.ts'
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
    expect(tree(f.dir)).toEqual(before)
    expect(readdirSync(f.home).sort()).toEqual(pids)
  })

  it('--yes points .mcp.json and the launch script here, clears dead pid files, adds the kit hooks, keeps the owner files, and verifies', () => {
    const f = oldFolder()
    const before = tree(f.dir)
    const mcpBefore = JSON.parse(readFileSync(join(f.dir, '.mcp.json'), 'utf8'))
    const { result, code } = repairAgentFolder(envFor(f), f.dir, true, deps(f))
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
  fakeProgram(
    join(bin, 'bun'),
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit ${exit}; fi\necho "cannot run the clone" >&2\nexit 1\n`,
  )
  return bin
}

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
  }
  expect(tree(f.dir)).toEqual(before)
})

describe('only what is Talos', () => {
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
      // stale it again and repair again: a second backup under its own name
      writeFileSync(sp, mine)
      const again = repairAgentFolder(envFor(f), f.dir, true, deps(f))
      expect(again.code, again.result.why).toBe(0)
      expect(readdirSync(f.dir).filter((n) => n.startsWith('start-talos.sh.bak-'))).toHaveLength(2)
    })
  })
})
