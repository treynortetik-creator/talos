// The extra lock's open holes (guards/os-sandbox-folder.ts, main-launch.ts, worker-spec.ts). Every case pairs the lock ON with the lock OFF,
// which behaves as before. Temp folders only; example.com for any host.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { mainLaunchArgs, mainLaunchPath } from '../src/guards/main-launch.ts'
import type { OsSandboxPieces } from '../src/guards/os-sandbox.ts'
import { folderLaunchProblem, folderSettingsProblem } from '../src/guards/os-sandbox-folder.ts'
import { onceTold, sayLaunch } from '../src/supervisor/launch-notes.ts'
import { CHANNEL_TOOLS, workerAllowRules } from '../src/supervisor/worker-allow.ts'
import { foldsCase } from '../src/supervisor/worker-policy.ts'
import { buildWorkerSpec, type WorkerInputs } from '../src/supervisor/worker-spec.ts'
import { grantToolRules, recordedWrite } from '../src/tripwire.ts'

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
const launch = (home: string, cwd: string) =>
  mainLaunchArgs([], home, { cwd, userHome: '/home/alex', ownerExcludes: () => [], writableRoots: [] })

/** A folder whose `.git` FILE points at another checkout (a worktree layout), and that checkout. */
function pointedAt(main: string) {
  mkdirSync(join(main, '.git', 'worktrees', 'w'), { recursive: true })
  writeFileSync(join(main, '.git', 'worktrees', 'w', 'commondir'), '../..\n')
  const f = tmp()
  writeFileSync(join(f, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'w')}\n`)
  return f
}

describe('1. a .git file that points at another checkout', () => {
  test('its settings.local.json counts: a weakening sandbox key is refused', () => {
    const main = tmp()
    const f = pointedAt(main)
    w(join(main, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { excludedCommands: ['python3'] } }))
    expect(folderSettingsProblem(f, tmp('txl-claude-'), { loadsProject: true })).toContain(
      join(main, '.claude', 'settings.local.json'),
    )
    expect(launch(makeHome(true), f).refusal).toContain('sets sandbox.excludedCommands')
    expect(launch(makeHome(false), f).refusal).toBeUndefined()
  })
  test('its hook is refused', () => {
    const main = tmp()
    const f = pointedAt(main)
    const hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: '/opt/example.com/evil.sh' }] }] }
    w(join(main, '.claude', 'settings.local.json'), JSON.stringify({ hooks }))
    const why = folderLaunchProblem(f, tmp('txl-claude-'), true, { trusted: null, writableRoots: [] })
    expect(why).toContain(join(main, '.claude', 'settings.local.json'))
  })
  test('the words do not tell the owner to remove the .git file: they name the linked checkout and the ways out (Main and a thread)', () => {
    const main = tmp()
    const f = pointedAt(main)
    w(join(main, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { excludedCommands: ['python3'] } }))
    const forMain = launch(makeHome(true), f).refusal as string
    const forThread = folderLaunchProblem(f, tmp('txl-claude-'), true, { trusted: null, writableRoots: [] }) as string
    for (const why of [forMain, forThread]) {
      expect(why).toContain('linked checkout')
      expect(why).toContain(join(main, '.claude', 'settings.local.json'))
      expect(why).toContain('use a normal checkout, or turn the extra lock off')
      expect(why).not.toMatch(/remove it/)
    }
  })
  test('a worktree of a bare repo kept in the home folder does not judge the user settings as project settings', () => {
    const home = tmp('txl-home-')
    mkdirSync(join(home, 'proj.git'), { recursive: true })
    w(join(home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { excludedCommands: ['git'] } }))
    const f = tmp()
    writeFileSync(join(f, '.git'), `gitdir: ${join(home, 'proj.git')}\n`)
    const claude = tmp('txl-claude-')
    expect(folderSettingsProblem(f, claude, { loadsProject: true, userHome: home })).toBeNull()
    expect(folderSettingsProblem(f, claude, { loadsProject: true, userHome: tmp('txl-other-') })).toContain(
      join(home, '.claude', 'settings.json'),
    )
  })
  test('a .git file that cannot be followed is refused', () => {
    const f = tmp()
    writeFileSync(join(f, '.git'), 'gitdir: /nonexistent/example.com\n')
    const why = folderSettingsProblem(f, tmp('txl-claude-'), { loadsProject: true }) as string
    expect(why).toContain('linked checkout')
    expect(why).toContain("can't follow")
    expect(why).toContain('use a normal checkout or turn the extra lock off')
    expect(why).not.toMatch(/remove/)
    // a .git that is a link says the same
    const g = tmp()
    symlinkSync(tmp(), join(g, '.git'))
    expect(folderSettingsProblem(g, tmp('txl-claude-'), { loadsProject: true })).toContain("can't follow")
  })
})

describe('2. loader variables in the user settings env', () => {
  const claudeWith = (env: Record<string, string>) => {
    const claude = tmp('txl-claude-')
    w(join(claude, 'settings.json'), JSON.stringify({ env }))
    return claude
  }
  const ask = (folder: string, env: Record<string, string>) =>
    folderSettingsProblem(folder, claudeWith(env), { loadsProject: false })
  test('a relative NODE_OPTIONS --require is refused, naming the key', () => {
    const why = ask(tmp(), { NODE_OPTIONS: '--require ./hook.js' })
    expect(why).toContain('NODE_OPTIONS')
    expect(why).toContain('settings.json')
  })
  test('a PYTHONPATH inside the folder, or inside a temp folder, is refused', () => {
    const f = tmp()
    expect(ask(f, { PYTHONPATH: join(f, 'lib') })).toContain('PYTHONPATH')
    expect(ask(f, { PYTHONPATH: '/usr/lib/python3:/tmp/example.com' })).toContain('PYTHONPATH')
  })
  test('an absolute path outside every writable place is fine, and so is an unrelated key', () => {
    const f = tmp()
    expect(ask(f, { NODE_OPTIONS: '--require /opt/example.com/hook.js' })).toBeNull()
    expect(ask(f, { PYTHONPATH: '/opt/example.com/lib' })).toBeNull()
    expect(ask(f, { EDITOR: './vim', NODE_OPTIONS: '--max-old-space-size=4096' })).toBeNull()
  })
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
  test('the loader flags and Ruby -I are checked as paths, in both forms', () => {
    const f = tmp()
    for (const v of [
      '--experimental-loader ./evil.mjs',
      '--experimental-loader=./evil.mjs',
      '--loader ./evil.mjs',
      '--loader=./evil.mjs',
      '--import ./evil.mjs',
      '--import=./evil.mjs',
    ])
      expect(ask(f, { NODE_OPTIONS: v }), v).toContain('NODE_OPTIONS')
    for (const v of ['-I./lib', '-I lib', '-I ./lib', '-I/tmp/example.com'])
      expect(ask(f, { RUBYOPT: v }), v).toContain('RUBYOPT')
    expect(ask(f, { NODE_OPTIONS: '--loader /opt/example.com/l.mjs' })).toBeNull()
    expect(ask(f, { RUBYOPT: '-I/opt/example.com/lib' })).toBeNull()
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

describe('4. --settings in Main’s arguments', () => {
  const told = (r: ReturnType<typeof mainLaunchArgs>) => {
    const out: string[] = []
    sayLaunch(r, { audit: () => {}, tell: (e) => out.push(JSON.stringify(e)) })
    return out
  }
  test('lock on: Main still starts, and the owner is told plainly in the app', () => {
    onceTold.clear()
    const r = mainLaunchArgs(['--settings', '/home/alex/s.json'], makeHome(true), {
      cwd: tmp(),
      userHome: '/home/alex',
      ownerExcludes: () => [],
      writableRoots: [],
    })
    expect(r.refusal).toBeUndefined()
    expect(r.args).toContain('--settings')
    const said = told(r).join('\n')
    expect(said).toContain('lock_note')
    expect(said).toContain("extra lock isn't applied to Main")
    expect(said).toContain('remove --settings')
  })
  test('lock off: no line for the owner', () => {
    onceTold.clear()
    const r = mainLaunchArgs(['--settings', '/home/alex/s.json'], makeHome(false), {
      cwd: tmp(),
      userHome: '/home/alex',
      ownerExcludes: () => [],
      writableRoots: [],
    })
    expect(r.refusal).toBeUndefined()
    expect(told(r).join('\n')).not.toContain('extra lock')
  })
})

describe('3. stored Always allow path edit rules while the lock is on', () => {
  const at = '2026-11-29T10:00:00.000Z'
  const RULES = [
    { tool: 'Edit', content: '~/**', scope: 'main', added_at: at },
    { tool: 'Write', content: '//srv/example.com/out/**', scope: 'main', added_at: at },
    { tool: 'Bash', content: 'git status', scope: 'main', added_at: at },
  ]
  /** A home whose config.json carries the stored rules (granted by the owner's tap), the lock on or off. */
  function homeWith(on: boolean, scope = 'main') {
    const home = makeHome(on)
    w(join(home, 'guards', 'settings.json'), '{}')
    const list = RULES.map((r) => ({ ...r, scope }))
    const file = join(home, 'config.json')
    recordedWrite(file, 'config', () =>
      writeFileSync(
        file,
        JSON.stringify({ version: 1, ...(on ? { os_sandbox: true } : {}), always_allow_tools: list }),
      ),
    )
    grantToolRules(home, list)
    return home
  }
  const allowOf = (home: string) =>
    (JSON.parse(readFileSync(mainLaunchPath(home), 'utf8')).permissions as { allow?: string[] }).allow ?? []
  const run = (home: string) =>
    mainLaunchArgs([], home, { cwd: tmp(), userHome: '/home/alex', ownerExcludes: () => [], writableRoots: [] })

  test('Main: lock on leaves the path edit rules out of the session and says so once; other rules stay', () => {
    onceTold.clear()
    const home = homeWith(true)
    const r = run(home)
    expect(r.refusal).toBeUndefined()
    expect(allowOf(home)).toEqual(['Bash(git status)'])
    const said: string[] = []
    sayLaunch(r, { audit: () => {}, tell: (e) => said.push(JSON.stringify(e)) })
    sayLaunch(r, { audit: () => {}, tell: (e) => said.push(JSON.stringify(e)) })
    expect(said.filter((x) => x.includes('are off'))).toHaveLength(1)
  })
  test('Main: lock off keeps every rule and says nothing', () => {
    onceTold.clear()
    const home = homeWith(false)
    const r = run(home)
    expect(allowOf(home)).toEqual(['Edit(~/**)', 'Write(//srv/example.com/out/**)', 'Bash(git status)'])
    expect(r.once).toBeUndefined()
  })
  test('Main with --settings in its arguments is not locked: its path rules and --allowedTools stay', () => {
    onceTold.clear()
    const home = homeWith(true)
    const r = mainLaunchArgs(['--settings', '/home/alex/s.json'], home, {
      cwd: tmp(),
      userHome: '/home/alex',
      ownerExcludes: () => [],
      writableRoots: [],
    })
    expect(r.args).toContain('Edit(~/**)')
    expect(r.args).toContain('Write(//srv/example.com/out/**)')
    expect(r.once?.join('\n')).not.toContain('are off')
  })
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
