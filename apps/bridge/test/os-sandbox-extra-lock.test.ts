// The extra lock's open holes (guards/os-sandbox-folder.ts, main-launch.ts, worker-spec.ts). Every case pairs the lock ON with the lock OFF,
// which behaves as before. Temp folders only; example.com for any host.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { mainLaunchArgs } from '../src/guards/main-launch.ts'
import type { OsSandboxPieces } from '../src/guards/os-sandbox.ts'
import { folderSettingsProblem } from '../src/guards/os-sandbox-folder.ts'
import { CHANNEL_TOOLS, workerAllowRules } from '../src/supervisor/worker-allow.ts'
import { foldsCase } from '../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, type WorkerInputs } from '../src/supervisor/worker-spec.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p = 'txl-') => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}
const w = (p: string, s = '') => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, s)
}
function makeHome(on: boolean) {
  const home = tmp('txl-home-')
  w(join(home, 'config.json'), JSON.stringify({ ...loadExampleConfig('default'), ...(on ? { os_sandbox: true } : {}) }))
  if (on) w(join(home, 'guards', 'settings.json'), '{}')
  return home
}

describe('2. loader variables in the user settings env', () => {
  const claudeWith = (env: Record<string, string>) => {
    const claude = tmp('txl-claude-')
    w(join(claude, 'settings.json'), JSON.stringify({ env }))
    return claude
  }
  const ask = (folder: string, env: Record<string, string>) =>
    folderSettingsProblem(folder, claudeWith(env), { loadsProject: false })
  test('a bare relative word counts too: PYTHONPATH=lib, BASH_ENV=rc.sh, NODE_OPTIONS=-r evil', () => {
    const f = tmp()
    expect(ask(f, { PYTHONPATH: 'lib' })).toContain('PYTHONPATH')
    expect(ask(f, { PYTHONPATH: '/opt/example.com/lib:lib' })).toContain('PYTHONPATH')
    expect(ask(f, { PERL5LIB: 'lib' })).toContain('PERL5LIB')
    expect(ask(f, { BASH_ENV: 'rc.sh' })).toContain('BASH_ENV')
    expect(ask(f, { NODE_OPTIONS: '-r evil' })).toContain('NODE_OPTIONS')
    expect(ask(f, { NODE_OPTIONS: '-revil' })).toContain('NODE_OPTIONS')
    expect(ask(f, { NODE_OPTIONS: '--require=evil' })).toContain('NODE_OPTIONS')
    expect(ask(f, { NODE_OPTIONS: '--import evil' })).toContain('NODE_OPTIONS')
    expect(ask(f, { RUBYOPT: '-rbundler/setup' })).toContain('RUBYOPT')
    expect(ask(f, { NODE_OPTIONS: '-r /opt/example.com/x.js --max-old-space-size=4096' })).toBeNull()
  })
  test('lock on refuses at Main’s launch, lock off starts as before', () => {
    const f = tmp()
    const user = tmp('txl-user-')
    w(join(user, '.claude', 'settings.json'), JSON.stringify({ env: { BASH_ENV: './rc.sh' } }))
    const run = (home: string) =>
      mainLaunchArgs([], home, {
        cwd: f,
        userHome: user,
        claudeDir: join(user, '.claude'),
        ownerExcludes: () => [],
        writableRoots: [],
      })
    expect(run(makeHome(true)).refusal).toContain('BASH_ENV')
    expect(run(makeHome(false)).refusal).toBeUndefined()
  })
})

describe('3. stored Always allow path edit rules while the lock is on', () => {
  test('a thread: lock on drops them from the settings and from what the check expects, so the two still match; lock off keeps them', () => {
    const base = (over: Partial<WorkerInputs>): WorkerInputs => {
      const root = tmp()
      mkdirSync(join(root, 'agent'))
      mkdirSync(join(root, 'talos'))
      return {
        threadId: 'trip',
        sessionId: '11111111-2222-3333-4444-555555555555',
        resume: false,
        claudePath: '/usr/bin/claude',
        permissionHook: {
          script: join(root, 'talos', 'workers', '_hook', 'permission-relay.py'),
          python: '/usr/bin/python3',
        },
        baseEnv: { PATH: '/usr/bin', HOME: '/home/alex' },
        talosHome: join(root, 'talos'),
        agentDir: join(root, 'agent'),
        cwd: null,
        parentCwd: null,
        model: 'inherit',
        effort: null,
        nonce: 'ab'.repeat(16),
        permissionFlag: null,
        preamble: null,
        mcpConfigPath: null,
        main: { permissionArgs: [], defaultMode: null, mcpServers: [], denyRules: [] },
        alwaysAllow: ['Edit(~/**)', 'Bash(git status)'],
        ...over,
      }
    }
    const pieces: OsSandboxPieces = {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        allowAppleEvents: false,
        autoAllowBashIfSandboxed: false,
        enableWeakerNetworkIsolation: false,
        filesystem: { allowWrite: [], denyWrite: [], denyRead: [] },
      },
      env: {},
      excludes: { path: '/home/alex/excludes', lines: [] },
    }
    const allowIn = (i: WorkerInputs) =>
      (JSON.parse(buildWorkerSpec(i).settingsJSON).permissions as { allow: string[] }).allow
    const on = base({ osSandbox: pieces })
    const off = base({})
    expect(workerAllowRules(on)).toEqual([...CHANNEL_TOOLS, 'Bash(git status)'])
    expect(workerAllowRules(off)).toEqual([...CHANNEL_TOOLS, 'Edit(~/**)', 'Bash(git status)'])
    // a thread spec refuses a talos home on a case-folding disk, which a Mac's temp folder is: the spec half runs on Linux
    if (foldsCase(realpathSync(tmpdir()))) return
    expect(allowIn(on)).toEqual([...CHANNEL_TOOLS, 'Bash(git status)'])
    expect(allowIn(off)).toEqual([...CHANNEL_TOOLS, 'Edit(~/**)', 'Bash(git status)'])
  })
})
