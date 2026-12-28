// A thread's own live state file: what the generated settings register for it (SessionStart and PreCompact, the one edit it may
// make without a prompt), the seed the start makes, and the hook command run for real. Temp folders; nothing is launched.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedThreadState, threadStatePath, threadStateTemplate } from '../../src/supervisor/thread-state-seed.ts'
import { CHANNEL_TOOLS } from '../../src/supervisor/worker-allow.ts'
import { PYTHON_RULES, STATE_HOOK, workerHookDir } from '../../src/supervisor/worker-hook.ts'
import { fsProbe, stateFileAllowRules, stateFileDenyRules } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'
import { allowed, names, rulePath, ruleTool } from './rule-matcher.ts'

const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))
afterAll(cleanupReleases)

const NO_MANAGED = join(tmpdir(), 'talos-test-no-managed-settings')
// a Mac's temp folder folds case, which a pane's plan refuses: here the probe says it does not
const realStat = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realStat
})

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-tstate-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Hook = { matcher?: string; hooks: Array<{ type: string; timeout: number; command: string }> }
type Settings = { hooks: Record<string, Hook[]>; permissions: { allow?: string[]; deny: string[] } }

/** One start of thread `trip` (in the agent folder, or in a folder of its own), and what it wrote. */
function start(
  o: { own?: boolean; dry?: boolean; state?: boolean; setup?: (agentDir: string) => void; name?: string } = {},
) {
  const root = tmp()
  const userHome = join(root, 'home')
  const agentDir = join(userHome, 'agent')
  const talosHome = join(userHome, '.talos')
  const own = join(userHome, 'trip')
  for (const d of [agentDir, talosHome, own, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
  o.setup?.(agentDir)
  const events: Array<[string, Record<string, unknown>]> = []
  const planner = workerPlanner({
    threadFolders: () => [],
    kitVendor: sealedRelease(o.state === false ? { fresh: true, state: false } : {}),
    talosHome,
    userHome,
    agentDir,
    claudeDir: join(userHome, '.claude'),
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => ['--permission-mode=default'],
    managedDir: NO_MANAGED,
    audit: (e, d) => events.push([e, d ?? {}]),
  })
  const p = planner({
    thread: {
      id: 'trip',
      cwd: o.own ? own : agentDir,
      model: 'inherit',
      effort: null,
      parentCwd: null,
      name: o.name ?? 'Trip',
    },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
    ...(o.dry ? { dry: true } : {}),
  })
  if ('refused' in p) throw new Error(p.refused.detail)
  const settingsPath = join(talosHome, 'workers', 'trip', 'settings.json')
  const settings = o.dry ? null : (JSON.parse(readFileSync(settingsPath, 'utf8')) as Settings)
  return { p, settings, agentDir, talosHome, events }
}

describe('what the generated settings register', () => {
  for (const own of [false, true]) {
    it(`${own ? 'a thread in a folder of its own' : 'a thread in the agent folder'}: SessionStart and PreCompact`, () => {
      const w = start({ own })
      const s = w.settings as Settings
      const script = join(workerHookDir(w.talosHome), STATE_HOOK)
      const [ss] = s.hooks.SessionStart as Hook[]
      const [pc] = s.hooks.PreCompact as Hook[]
      expect(s.hooks.SessionStart).toHaveLength(1)
      expect(s.hooks.PreCompact).toHaveLength(1)
      expect(ss?.matcher).toBe('startup|resume|clear|compact|fork')
      expect(ss?.hooks[0]?.timeout).toBe(5)
      expect(pc?.matcher).toBeUndefined()
      const inject = ss?.hooks[0]?.command as string
      const save = pc?.hooks[0]?.command as string
      for (const [mode, cmd] of Object.entries({ inject, save })) {
        // the verified copy, never the checkout or the agent folder; the agent folder as an argument and in the fixed env
        expect(cmd).toContain(`f='${script}'`)
        expect(cmd).toContain(`${mode} '${w.agentDir}' '/nonexistent'`)
        // no bytecode is written or read beside the staged script
        expect(cmd).toContain('-B -X "pycache_prefix=$4"')
        expect(cmd).toContain(`CLAUDE_PROJECT_DIR='${w.agentDir}'`)
        expect(cmd).toContain('TALOS_SESSION_ROLE=worker')
        expect(cmd).toContain("TALOS_APP_WORKER_THREAD='trip'")
        expect(cmd).toContain('/usr/bin/env -i')
      }
      expect(inject.endsWith(`inject '${w.agentDir}' '/nonexistent'`)).toBe(true)
      expect(save.endsWith(`save '${w.agentDir}' '/nonexistent'`)).toBe(true)
      // the permission hook is still there, once, beside them
      expect(s.hooks.PermissionRequest).toHaveLength(1)
    })
  }
  it('no deny rule of the generated settings covers the state file', () => {
    const w = start()
    const file = `${w.agentDir}/threads/trip.state.md`
    for (const rule of (w.settings as Settings).permissions.deny)
      for (const tool of ['Edit', 'Write'])
        if (rule.startsWith(`${ruleTool(tool)}(`)) expect(names(rulePath(rule), file), rule).toBe(false)
  })
})

describe('the allow rule covers the state file; its children and every sibling stay refused', () => {
  // the generated settings of a real start (allow and deny as a session gets them), not hand-written shapes
  const w = () => {
    const { agentDir: agent, settings } = start()
    const { allow = [], deny } = (settings as Settings).permissions
    return { agent, file: `${agent}/threads/trip.state.md`, allow, deny }
  }
  it('the allow is exactly one absolute path, the deny is its children', () => {
    const { agent, allow, deny } = w()
    expect(allow).toEqual([`Edit(/${agent}/threads/trip.state.md)`, ...CHANNEL_TOOLS])
    expect(deny).toContain(`Edit(/${agent}/threads/trip.state.md/*)`)
    expect(stateFileDenyRules('/home/user/agent', 'trip')).toEqual(['Edit(//home/user/agent/threads/trip.state.md/*)'])
    expect(stateFileAllowRules('/home/user/agent', 'trip')).toEqual(['Edit(//home/user/agent/threads/trip.state.md)'])
  })
  it('both spellings, in allow and in deny, when the folder is reached through a link', () => {
    const root = tmp()
    mkdirSync(join(root, 'real'))
    symlinkSync(join(root, 'real'), join(root, 'link'))
    for (const [rules, tail] of [
      [stateFileAllowRules(join(root, 'link'), 'trip'), ''],
      [stateFileDenyRules(join(root, 'link'), 'trip'), '/*'],
    ] as const)
      expect(rules).toEqual([
        `Edit(/${join(root, 'link')}/threads/trip.state.md${tail})`,
        `Edit(/${join(root, 'real')}/threads/trip.state.md${tail})`,
      ])
  })
  for (const tool of ['Edit', 'Write'])
    it(`${tool}: the file itself is allowed; its children, a folder form and every sibling are not`, () => {
      const { agent, file, allow, deny } = w()
      expect(allowed(allow, deny, tool, file)).toBe(true)
      for (const path of [
        `${file}/x`, // a child (Write would make the parent folder)
        `${file}/a/b`,
        `${file}/planted/CLAUDE.md`,
        `${agent}/threads/TRIP.state.md/x`, // matching ignores case
        `${agent}/threads/other.state.md`, // another thread's file
        `${file}.bak`, // a backup beside it
        `${file}/../x`, // normalised to threads/x
        `${agent}/threads/trip/WORKER.md`,
        `${agent}/threads/trip.md`,
        `${agent}/threads/../memory/STATE.md`, // Main's state, by a `..` path
        `${agent}/memory/STATE.md`,
        `${agent}/CLAUDE.md`,
        `${agent}/hooks/guard.py`,
      ])
        expect(allowed(allow, deny, tool, path), path).toBe(false)
    })
  it('a folder name with a rule metacharacter or a quote gets no rule (the session asks instead)', () => {
    for (const tail of ['*b', '[b]', '(b)', "'b", '"b', '\\b', '\nb', '{b}']) {
      const bad = `/home/user/a${tail}`
      expect(stateFileAllowRules(bad, 'trip')).toEqual([])
      expect(stateFileDenyRules(bad, 'trip')).toEqual([])
    }
  })
})

describe('the seed', () => {
  it('creates the template once (0600, threads/ 0700) and never overwrites it', () => {
    const agent = tmp()
    expect(seedThreadState(agent, 'trip', 'Trip')).toEqual({ ok: 'created' })
    const file = threadStatePath(agent, 'trip')
    expect(readFileSync(file, 'utf8')).toBe(threadStateTemplate('trip', 'Trip'))
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(agent, 'threads')).mode & 0o777).toBe(0o700)
    writeFileSync(file, 'my notes\n')
    expect(seedThreadState(agent, 'trip', 'Trip')).toEqual({ ok: 'exists' })
    expect(readFileSync(file, 'utf8')).toBe('my notes\n')
  })
  it('a folder inherits earlier notes once and skips links', () => {
    const agent = tmp()
    const folder = tmp()
    const seed = (id: string) => seedThreadState(folder, id, id, false, '.talos-threads', '', agent)
    const read = (id: string) => readFileSync(join(folder, '.talos-threads', `${id}.state.md`), 'utf8')
    seedThreadState(agent, 'trip', 'Trip', false, undefined, 'starting notes')
    seed('trip')
    writeFileSync(threadStatePath(agent, 'trip'), 'later')
    seed('trip')
    expect(read('trip')).toContain('starting notes')
    symlinkSync(threadStatePath(agent, 'trip'), threadStatePath(agent, 'other'))
    seed('other')
    expect(read('other')).not.toContain('later')
  })
  it('refuses a symlinked threads/ and a symlinked state file, and writes through neither', () => {
    const agent = tmp()
    const out = tmp()
    symlinkSync(out, join(agent, 'threads'))
    expect('problem' in seedThreadState(agent, 'trip', 'Trip')).toBe(true)
    expect(existsSync(join(out, 'trip.state.md'))).toBe(false)
    rmSync(join(agent, 'threads'))
    mkdirSync(join(agent, 'threads'))
    symlinkSync(join(out, 'target.md'), join(agent, 'threads', 'trip.state.md'))
    expect('problem' in seedThreadState(agent, 'trip', 'Trip')).toBe(true)
    expect(existsSync(join(out, 'target.md'))).toBe(false)
  })
})

describe('the command, run for real', () => {
  // The start's own command, in a clean shell as Claude Code would start it: the copy staged from the sealed release, the python3
  // resolved for it, the agent folder and the thread fixed by the command (a session's own environment says nothing here).
  const py = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
  const run = (command: string, stdin: string, home: string, state: string) =>
    spawnSync('/bin/sh', ['-c', command], {
      input: stdin,
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        XDG_STATE_HOME: state,
        TALOS_SESSION_ROLE: 'main',
        TALOS_APP_WORKER_THREAD: 'other',
      },
    })
  it('SessionStart puts the thread’s file back, whatever the session’s own role and thread say; PreCompact saves its carry', () => {
    const w = start({ own: true })
    const s = w.settings as Settings
    const home = tmp()
    const state = join(home, 'state')
    mkdirSync(join(w.agentDir, '.learnings'), { recursive: true })
    // the guard keeps corrections dated in the hook's own last 3 days (compaction-guard.py, time.localtime), and the hook runs
    // under `env -i`: no TZ, so the machine's zone. Date the row the same way, not by this process's zone (CI's hostile run sets
    // TZ to Kiritimati or Pago Pago for every process, which can be a day away from the machine's).
    const day = spawnSync('/usr/bin/env', ['-i', '/bin/date', '+%Y-%m-%d'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(
      join(w.agentDir, '.learnings', 'LEARNINGS.md'),
      `# L\n\n## ${day} — keep every row (correction)\n**What happened:** x.\n**Rule (apply every time):** y.\n`,
    )
    writeFileSync(threadStatePath(w.agentDir, 'trip'), '# Trip live state (thread trip)\n- 2026-11-18 book the ferry\n')
    const inject = (s.hooks.SessionStart as Hook[])[0]?.hooks[0]?.command as string
    const save = (s.hooks.PreCompact as Hook[])[0]?.hooks[0]?.command as string
    // the PATH the session's python3 was resolved on is the fixed /usr/bin:/bin of the command: use a command with that python
    const withPy = (c: string) =>
      c.replace(/exec \/usr\/bin\/env -i/, `exec /usr/bin/env -i`).replace(/'[^']*python[^']*'/, `'${py}'`)
    const out = run(withPy(inject), '{"source":"startup"}', home, state)
    expect(out.status).toBe(0)
    const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string
    expect(ctx).toContain(
      '# LIVE STATE for thread trip (from threads/trip.state.md; keep it current the same turn anything changes)',
    )
    expect(ctx).toContain('book the ferry')
    expect(run(withPy(save), '{"session_id":"s1"}', home, state).status).toBe(0)
    const after = run(withPy(inject), '{"source":"compact"}', home, state)
    const ctx2 = JSON.parse(after.stdout).hookSpecificOutput.additionalContext as string
    expect(ctx2).toContain('keep every row')
    expect(ctx2).toContain('These were carried across a compaction by a hook')
    // no bytecode was written beside the staged script
    expect(readdirSync(workerHookDir(w.talosHome)).filter((n) => n.endsWith('.pyc') || n === '__pycache__')).toEqual([])
  })
})
