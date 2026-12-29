// The OS sandbox review's four blockers (guards/os-sandbox.ts, guards/os-sandbox-folder.ts): ways a sandboxed session could run
// code OUTSIDE the sandbox. 1 Main's hook and script files in its own (writable) folder; 2 workers/** and the permission-hook copy;
// 3 bridge.env, mod.key and apps/catalog.json; 4 a project or local settings file that weakens the sandbox. Temp folders only.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { osSandboxCheck } from '../src/doctor-sandbox.ts'
import { launchDefaults, mainLaunchArgs } from '../src/guards/main-launch.ts'
import { osSandboxSettings, planOsSandbox } from '../src/guards/os-sandbox.ts'
import { buildGuardConfig, guardDecision, HOME_NEVER, HOME_READ_ONLY, HOME_WRITE_DENIED } from '../src/guards/rules.ts'

const dirs: string[] = []
const KIT_HOME_WAS = process.env.TALOS_KIT_HOME
afterEach(() => {
  // the kit release the folder's links must lead into (talos.ts kitVendorDir reads this): makeAgent points it at its own
  if (KIT_HOME_WAS === undefined) delete process.env.TALOS_KIT_HOME
  else process.env.TALOS_KIT_HOME = KIT_HOME_WAS
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(d, 0o755)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})
const tmp = (p = 'tsbx2-') => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}
const w = (p: string, s = '') => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, s)
}
function makeHome(on = false) {
  const home = tmp('tsbx2-home-')
  w(join(home, 'config.json'), JSON.stringify({ ...loadExampleConfig('default'), ...(on ? { os_sandbox: true } : {}) }))
  // the lock needs the guards for Main (they carry the deny on the lock's own files)
  if (on) w(join(home, 'guards', 'settings.json'), '{}')
  return home
}
/** A Main folder as the kit installer makes it: hooks and scripts are links into a kit release, settings run the hooks. */
function makeAgent() {
  const agent = tmp('tsbx2-agent-')
  const rel = tmp('tsbx2-release-')
  process.env.TALOS_KIT_HOME = rel
  mkdirSync(join(rel, 'hooks'))
  mkdirSync(join(rel, 'scripts'))
  w(join(rel, 'hooks', 'pre-tool-guard.py'), 'print(1)')
  w(join(rel, 'hooks', 'status.py'), 'print(1)')
  w(join(rel, 'scripts', 'run.sh'), '#!/bin/sh\n')
  w(join(rel, 'mcp', 'mcp.py'), 'print(1)')
  symlinkSync(join(rel, 'hooks'), join(agent, 'hooks'))
  symlinkSync(join(rel, 'scripts'), join(agent, 'scripts'))
  w(join(agent, 'CLAUDE.md'), 'x')
  w(join(agent, 'AGENTS.md'), 'x')
  w(
    join(agent, '.mcp.json'),
    JSON.stringify({ mcpServers: { local: { command: 'python3', args: [join(rel, 'mcp', 'mcp.py')] } } }),
  )
  w(
    join(agent, '.claude', 'settings.json'),
    JSON.stringify({
      statusLine: { type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/hooks/status.py"' },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/hooks/pre-tool-guard.py"' }],
          },
        ],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude placeholder
        Stop: [{ hooks: [{ type: 'command', command: '"${CLAUDE_PROJECT_DIR}"/scripts/run.sh' }] }],
      },
    }),
  )
  return { agent, rel }
}
const input = (home: string, folder: string) => ({
  talosHome: home,
  userHome: '/home/alex',
  folder,
  platform: 'darwin' as const,
})

describe('1. Main’s hook and script files in its own folder cannot be replaced', () => {
  test('the folder’s hooks, scripts, kit, .claude, .mcp.json and instruction files are unwritable, the links by their own name', () => {
    const home = makeHome()
    const { agent } = makeAgent()
    mkdirSync(join(agent, 'kit'))
    const deny = osSandboxSettings(input(home, agent)).sandbox.filesystem.denyWrite
    for (const n of ['hooks', 'scripts', 'kit', '.claude', '.mcp.json', 'CLAUDE.md', 'AGENTS.md'])
      expect(deny, n).toContain(join(agent, n))
  })
})

describe('2. workers/** is not writable from a session', () => {
  test('a worker whose folder is under <home>/workers/<id> still cannot write workers/_hook or its settings.json', () => {
    const home = makeHome()
    const cwd = join(home, 'workers', 'trip')
    mkdirSync(join(home, 'workers', '_hook'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    w(join(home, 'workers', 'trip', 'settings.json'), '{}')
    const deny = osSandboxSettings(input(home, cwd)).sandbox.filesystem.denyWrite
    // the denied parent covers _hook and settings.json: the sandbox's deny wins over a writable cwd below it
    expect(deny).toContain(join(home, 'workers'))
    const r = planOsSandbox(true, { talosHome: home, userHome: '/home/alex', folder: cwd }, true)
    expect('pieces' in r && r.pieces?.sandbox.filesystem.denyWrite).toContain(join(home, 'workers'))
  })
})

describe('3. bridge.env, mod.key and apps/catalog.json', () => {
  test('the shell guard (the floor with the switch off) protects them too', () => {
    expect(HOME_READ_ONLY).toContain('bridge.env')
    expect(HOME_READ_ONLY).toContain('apps/catalog.json')
    expect(HOME_NEVER).toContain('mod.key')
    for (const n of ['bridge.env', 'mod.key', 'apps/catalog.json']) expect(HOME_WRITE_DENIED).toContain(n)
    const user = tmp('tsbx2-user-')
    const home = join(user, '.config', 'talos')
    const checkout = tmp('tsbx2-co-')
    mkdirSync(join(home, 'apps'), { recursive: true })
    const cfg = buildGuardConfig({ home, checkout, claudeHome: join(user, '.claude'), userHome: user })
    const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)
    const file = (file_path: string) => guardDecision({ tool_name: 'Write', tool_input: { file_path } }, cfg)
    expect(bash(`echo FFMPEG=/tmp/x >> ${home}/bridge.env`)).toBeDefined()
    expect(bash(`python3 -c "open('${home}/apps/catalog.json','w')"`)).toBeDefined()
    expect(bash(`cat ${home}/mod.key`)).toBeDefined()
    expect(file(join(home, 'bridge.env'))).toBeDefined()
    expect(file(join(home, 'mod.key'))).toBeDefined()
    expect(file(join(home, 'apps', 'catalog.json'))).toBeDefined()
    // reading the first and the last stays allowed
    expect(bash(`cat ${home}/bridge.env`)).toBeUndefined()
  })
})

describe('4. a settings file in the folder cannot weaken the sandbox', () => {
  test('the refusal reaches Main’s launch, the thread-session start and doctor', () => {
    const home = makeHome(true)
    const f = tmp()
    w(join(f, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { excludedCommands: ['python3'] } }))
    const r = mainLaunchArgs([], home, { cwd: f, userHome: '/home/alex', ownerExcludes: () => [], writableRoots: [] })
    expect(r.refusal).toContain('sets sandbox.excludedCommands')
    const p = planOsSandbox(true, { talosHome: home, userHome: '/home/alex', folder: f }, true)
    expect('refusal' in p && p.refusal).toContain('sets sandbox.excludedCommands')
    expect(osSandboxCheck(home, f)).toMatchObject({
      level: 'FAIL',
      detail: expect.stringContaining('sets sandbox.excludedCommands'),
    })
  })
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
