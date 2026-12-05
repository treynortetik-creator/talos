// A rooted (Talos distro) thread session gets the kit's thread-state hook from root's verified release: SessionStart (inject) and
// PreCompact (save), nothing else new. The settings come from the real planner; the generated commands are run for real. The
// rooted validator derives the expected hook table itself and refuses any other. Temp folders; nothing is launched.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { leadSettings } from '../../src/lead/settings.ts'
import { KIT_MARKETPLACE, MANAGED_SETTINGS, ROOTED_KIT, rootedHookDir } from '../../src/supervisor/rooted-kit.ts'
import {
  PYTHON_RULES,
  releaseContentSha,
  releaseHook,
  rootedWorkerHook,
  STATE_FILES,
  STATE_HOOK,
  workerHookDir,
} from '../../src/supervisor/worker-hook.ts'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import {
  permissionHookCommand,
  rootedHookOnly,
  threadStateHookCommand,
  WorkerSpecRefused,
} from '../../src/supervisor/worker-spec.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

const savedPythonRules = { ...PYTHON_RULES }
const savedRoot = { ...ROOTED_KIT }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => {
  Object.assign(PYTHON_RULES, savedPythonRules)
  Object.assign(ROOTED_KIT, savedRoot)
})
afterAll(cleanupReleases)

const NO_MANAGED = join(tmpdir(), 'talos-test-no-managed-settings')
// skip: the fence refuses a case-folding temp folder (a Mac's), as in the other launch tests
const onCaseExactTmp = it.skipIf(foldsCase(realpathSync(tmpdir())))
const py = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-rooted-state-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Entry = { matcher?: string; hooks: Array<{ type: string; timeout: number; command: string }> }
type Settings = {
  hooks: Record<string, Entry[]>
  permissions: { allow?: string[]; deny: string[] }
  statusLine: { command: string }
}

/** A Talos distro whose "root" is this test's own uid, with root's release (older: without the thread-state files). */
function distro(state: boolean, noCaps = false) {
  const box = tmp()
  mkdirSync(join(box, 'talos-wsl'))
  chmodSync(join(box, 'talos-wsl'), 0o755)
  writeFileSync(join(box, 'talos-wsl', 'marker'), 'talos\n')
  chmodSync(join(box, 'talos-wsl', 'marker'), 0o644)
  mkdirSync(join(box, 'etc-talos'))
  chmodSync(join(box, 'etc-talos'), 0o755)
  const vendor = sealedRelease({ fresh: true, state, noCaps })
  mkdirSync(join(vendor, '.claude-plugin'), { mode: 0o755 })
  writeFileSync(join(vendor, '.claude-plugin', 'marketplace.json'), KIT_MARKETPLACE)
  chmodSync(join(vendor, '.claude-plugin', 'marketplace.json'), 0o444)
  const record = {
    v: 1,
    version: '9.9.9-test',
    content_sha256: releaseContentSha(join(vendor, 'current', 'talos-kit')),
  }
  writeFileSync(join(box, 'etc-talos', 'kit-release'), JSON.stringify(record))
  chmodSync(join(box, 'etc-talos', 'kit-release'), 0o644)
  mkdirSync(join(box, 'claude-code'))
  chmodSync(join(box, 'claude-code'), 0o755)
  writeFileSync(join(box, 'claude-code', 'managed-settings.json'), MANAGED_SETTINGS)
  chmodSync(join(box, 'claude-code', 'managed-settings.json'), 0o644)
  Object.assign(ROOTED_KIT, {
    managed: join(box, 'claude-code', 'managed-settings.json'),
    marker: join(box, 'talos-wsl', 'marker'),
    etc: join(box, 'etc-talos'),
    vendor,
    root: process.getuid?.() ?? 0,
  })
  return { vendor, hooks: join(realpathSync(vendor), 'releases', '9.9.9-test', 'talos-kit', 'hooks') }
}

/** One start of thread `trip` in a folder of its own (or the agent folder) through the real planner. */
function start(state = true, own = true, lead = false, marker?: string, noCaps = false) {
  const d = distro(state, noCaps)
  const root = tmp()
  const userHome = join(root, 'home')
  const agentDir = join(userHome, 'agent')
  const talosHome = join(userHome, '.talos')
  const folder = join(userHome, 'trip')
  for (const x of [agentDir, talosHome, folder, join(userHome, '.claude')]) mkdirSync(x, { recursive: true })
  writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
  if (lead) {
    // a lead as `lead init` leaves it: the fence in its folder's settings, the marker, its BOARD.md
    const fence = leadSettings({
      agentDir,
      talosHome,
      home: userHome,
      claudeDir: join(userHome, '.claude'),
      folder,
      profile: 'light',
    })
    mkdirSync(join(folder, '.claude'), { recursive: true })
    writeFileSync(join(folder, '.claude', 'settings.json'), JSON.stringify(fence))
    writeFileSync(
      join(folder, '.talos-lead'),
      marker ?? JSON.stringify({ thread: 'trip', protect: [agentDir, talosHome] }),
    )
    writeFileSync(join(folder, 'BOARD.md'), '# Board\n- ship the ferry plan\n')
  }
  const planner = workerPlanner({
    threadFolders: () => [],
    kitVendor: d.vendor,
    talosHome,
    userHome,
    agentDir,
    claudeDir: join(userHome, '.claude'),
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => ['--permission-mode=default'],
    managedDir: NO_MANAGED,
    resolvePython: () => py,
  })
  const p = planner({
    thread: { id: 'trip', cwd: own ? folder : agentDir, model: 'inherit', effort: null, parentCwd: null, name: 'Trip' },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
  })
  if ('refused' in p) throw new Error(p.refused.detail)
  const settings = JSON.parse(readFileSync(join(talosHome, 'workers', 'trip', 'settings.json'), 'utf8')) as Settings
  return { p, settings, agentDir, talosHome, userHome, folder, own, hooks: d.hooks }
}

describe('a rooted plan registers the thread-state hook from root’s release', () => {
  onCaseExactTmp(
    'SessionStart inject and PreCompact save run root’s own file; the permission hook stays; no allow rule',
    () => {
      const w = start()
      const script = join(w.hooks, STATE_HOOK)
      const [ss] = w.settings.hooks.SessionStart as Entry[]
      const [pc] = w.settings.hooks.PreCompact as Entry[]
      expect(w.settings.hooks.SessionStart).toHaveLength(1)
      expect(w.settings.hooks.PreCompact).toHaveLength(1)
      expect(ss?.matcher).toBe('startup|resume|clear|compact|fork')
      expect(ss?.hooks[0]?.timeout).toBe(5)
      expect(pc?.matcher).toBeUndefined()
      expect(ss?.hooks[0]?.command).toContain(`f='${script}'`)
      expect(ss?.hooks[0]?.command.endsWith(`inject '${w.agentDir}' '/nonexistent'`)).toBe(true)
      expect(pc?.hooks[0]?.command).toContain(`f='${script}'`)
      expect(pc?.hooks[0]?.command.endsWith(`save '${w.agentDir}' '/nonexistent'`)).toBe(true)
      expect(Object.keys(w.settings.hooks).sort()).toEqual(['PermissionRequest', 'PreCompact', 'SessionStart'])
      // rooted mode narrows only: no allow rule, and no copy staged in the Talos home
      expect(w.settings.permissions.allow).toBeUndefined()
      expect(existsSync(join(workerHookDir(w.talosHome), STATE_HOOK))).toBe(false)
      expect((w.p as { launch: { env: Record<string, string> } }).launch.env.TALOS_APP_THREAD_STATE).toBe('1')
    },
  )

  onCaseExactTmp('the generated commands, run: save, then the state and the carry come back after a compaction', () => {
    const w = start()
    const home = tmp()
    const stateHome = join(home, 'state')
    const day = spawnSync('/usr/bin/env', ['-i', '/bin/date', '+%Y-%m-%d'], { encoding: 'utf8' }).stdout.trim()
    mkdirSync(join(w.agentDir, '.learnings'), { recursive: true })
    writeFileSync(
      join(w.agentDir, '.learnings', 'LEARNINGS.md'),
      `# L\n\n## ${day} — keep every row (correction)\n**What happened:** x.\n**Rule (apply every time):** y.\n`,
    )
    writeFileSync(join(w.agentDir, 'threads', 'trip.state.md'), '# Trip live state (thread trip)\n- book the ferry\n')
    const run = (command: string, stdin: string) =>
      spawnSync('/bin/sh', ['-c', command], {
        input: stdin,
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: home, XDG_STATE_HOME: stateHome, TALOS_SESSION_ROLE: 'main' },
      })
    const inject = (w.settings.hooks.SessionStart as Entry[])[0]?.hooks[0]?.command as string
    const save = (w.settings.hooks.PreCompact as Entry[])[0]?.hooks[0]?.command as string
    const first = run(inject, '{"source":"startup"}')
    expect(first.status).toBe(0)
    expect(JSON.parse(first.stdout).hookSpecificOutput.additionalContext).toContain('book the ferry')
    expect(run(save, '{"session_id":"s1"}').status).toBe(0)
    const after = run(inject, '{"source":"compact"}')
    const ctx = JSON.parse(after.stdout).hookSpecificOutput.additionalContext as string
    expect(ctx).toContain('keep every row')
    expect(ctx).toContain('book the ferry')
  })

  onCaseExactTmp('a release without the thread-state files: no state hooks, no variable, no allow rule', () => {
    const w = start(false)
    expect(Object.keys(w.settings.hooks)).toEqual(['PermissionRequest'])
    expect(w.settings.permissions.allow).toBeUndefined()
    expect((w.p as { launch: { env: Record<string, string> } }).launch.env.TALOS_APP_THREAD_STATE).toBeUndefined()
  })

  onCaseExactTmp('the agent folder’s own thread gets it too', () => {
    const w = start(true, false)
    expect(Object.keys(w.settings.hooks).sort()).toEqual(['PermissionRequest', 'PreCompact', 'SessionStart'])
  })
})

describe('the rooted validator derives the whole hook table itself and refuses any other', () => {
  const fixed = (w: { talosHome: string; userHome: string; agentDir: string; folder: string; own: boolean }) => ({
    talosHome: w.talosHome,
    home: w.userHome,
    thread: 'trip',
    folder: w.own ? w.folder : w.agentDir,
    folderHooksCount: w.own,
    rooted: true as const,
  })
  /** What the supervisor trusts for this start: root's script, its own commands, and the state it derives from the active release. */
  function trusted(w: ReturnType<typeof start>) {
    const f = fixed(w)
    const script = join(w.hooks, 'permission-relay.py')
    return {
      dir: rootedHookDir() as string,
      script,
      command: permissionHookCommand(script, py, f),
      statusLine: w.settings.statusLine.command,
      state: { python: py, fixed: f, agentDir: w.agentDir },
    }
  }
  const clone = (w: ReturnType<typeof start>) =>
    JSON.parse(JSON.stringify(w.settings)) as Settings & Record<string, unknown>
  const refused = (s: unknown, r: Parameters<typeof rootedHookOnly>[1]) =>
    expect(() => rootedHookOnly(s as Record<string, unknown>, r)).toThrow(WorkerSpecRefused)

  onCaseExactTmp('the table the planner wrote passes', () => {
    const w = start()
    expect(() => rootedHookOnly(w.settings as unknown as Record<string, unknown>, trusted(w))).not.toThrow()
  })
  onCaseExactTmp('an older release (no state expected): the state hooks are refused', () => {
    const w = start()
    const { state: _s, ...older } = trusted(w)
    refused(w.settings, older)
    refused(w.settings, { ...older, state: null })
  })
  onCaseExactTmp('a staging copy in the Talos home, or another release’s file: refused', () => {
    const w = start()
    const was = join(w.hooks, STATE_HOOK)
    const swap = (to: string) => {
      const s = clone(w)
      for (const ev of ['SessionStart', 'PreCompact'])
        for (const e of s.hooks[ev] as Entry[]) for (const h of e.hooks) h.command = h.command.replaceAll(was, to)
      return s
    }
    refused(swap(join(workerHookDir(w.talosHome), STATE_HOOK)), trusted(w))
    refused(
      swap(join(dirname(dirname(dirname(dirname(w.hooks)))), '1.0.0', 'talos-kit', 'hooks', STATE_HOOK)),
      trusted(w),
    )
    refused(swap(join(w.hooks, 'other.py')), trusted(w))
  })
  onCaseExactTmp('an altered command, matcher, timeout, extra entry or event: refused', () => {
    const w = start()
    const edits: Array<(s: Settings & Record<string, unknown>) => void> = [
      (s) => {
        const h = (s.hooks.SessionStart as Entry[])[0]?.hooks[0] as Entry['hooks'][number]
        h.command = `${h.command}; /bin/true`
      },
      (s) => {
        const h = (s.hooks.PreCompact as Entry[])[0]?.hooks[0] as Entry['hooks'][number]
        h.command = h.command.replace(' save ', ' inject ')
      },
      (s) => {
        ;(s.hooks.SessionStart as Entry[])[0]!.matcher = 'startup'
      },
      (s) => {
        ;(s.hooks.PreCompact as Entry[])[0]!.matcher = 'manual'
      },
      (s) => {
        ;((s.hooks.SessionStart as Entry[])[0]?.hooks[0] as Entry['hooks'][number]).timeout = 3600
      },
      (s) => {
        ;(s.hooks.SessionStart as Entry[]).push({ hooks: [{ type: 'command', timeout: 5, command: '/bin/true' }] })
      },
      (s) => {
        s.hooks.PreToolUse = [{ hooks: [{ type: 'command', timeout: 5, command: '/bin/true' }] }]
      },
      (s) => {
        delete s.hooks.PreCompact
      },
    ]
    for (const edit of edits) {
      const s = clone(w)
      edit(s)
      refused(s, trusted(w))
    }
  })
  onCaseExactTmp('an extra allow rule (the state file’s, as an unrooted session gets): refused', () => {
    const w = start()
    const s = clone(w)
    s.permissions.allow = [`Edit(/${w.agentDir}/threads/trip.state.md)`]
    refused(s, trusted(w))
  })
  it('the helper builds the same command the validator derives (one source)', () => {
    expect(
      threadStateHookCommand(
        '/r/hooks/thread-state.py',
        '/usr/bin/python3',
        'save',
        { talosHome: '/h/.t', home: '/h', thread: 'trip', folder: '/h/a', rooted: true },
        '/h/a',
      ),
    ).toContain("save '/h/a' '/nonexistent'")
  })
})

describe('rootedWorkerHook re-checks the state files against the verified record before it offers them', () => {
  const place = () => {
    distro(true)
    const r = releaseHook('')
    if ('problem' in r) throw new Error(r.problem)
    return r
  }
  const hook = (r: ReturnType<typeof place>, verified: Parameters<typeof rootedWorkerHook>[4]) =>
    rootedWorkerHook(r.source, { PATH: '/usr/bin' }, () => py, [], verified)
  const state = (h: ReturnType<typeof hook>) => ('problem' in h ? 'problem' : h.state)
  it('the verified record as it is: both state files come back; the permission hook is there either way', () => {
    const r = place()
    expect(Object.keys((state(hook(r, r.verified)) as Record<string, Buffer>) ?? {}).sort()).toEqual(
      [...STATE_FILES].sort(),
    )
  })
  for (const which of [...STATE_FILES, 'helper'] as const)
    it(`a ${which} whose hash differs from the verified record gives no state hooks (red without the re-check)`, () => {
      const r = place()
      const bent =
        which === 'helper'
          ? { ...r.verified, helper: 'f'.repeat(64) }
          : { ...r.verified, state: { ...(r.verified.state as Record<string, string>), [which]: 'f'.repeat(64) } }
      const h = hook(r, bent)
      expect('problem' in h).toBe(false)
      expect(state(h)).toBeNull()
      expect((h as { hook: Buffer }).hook.length).toBeGreaterThan(0)
    })
  it('no verified record, or one without state: no state hooks', () => {
    const r = place()
    expect(state(hook(r, undefined))).toBeNull()
    expect(state(hook(r, { ...r.verified, state: null }))).toBeNull()
  })
})

describe('a rooted lead: its BOARD.md is the state file, named by the supervisor in the command', () => {
  const board = (w: { folder: string }) => `${w.folder}/BOARD.md`
  const trustedFor = (w: ReturnType<typeof start>, withBoard: boolean) => {
    const fixed = {
      talosHome: w.talosHome,
      home: w.userHome,
      thread: 'trip',
      folder: w.folder,
      folderHooksCount: true,
      rooted: true as const,
    }
    const script = join(w.hooks, 'permission-relay.py')
    return {
      dir: rootedHookDir() as string,
      script,
      command: permissionHookCommand(script, py, fixed),
      statusLine: w.settings.statusLine.command,
      state: { python: py, fixed, agentDir: w.agentDir, ...(withBoard ? { board: board(w) } : {}) },
    }
  }
  const settingsOf = (w: ReturnType<typeof start>) =>
    JSON.parse(JSON.stringify(w.settings)) as Settings & Record<string, unknown>
  const refused = (s: unknown, r: Parameters<typeof rootedHookOnly>[1]) =>
    expect(() => rootedHookOnly(s as Record<string, unknown>, r)).toThrow(WorkerSpecRefused)

  onCaseExactTmp(
    'the planner starts it: both hooks carry its board, no allow rule, the fence is the folder’s own',
    () => {
      const w = start(true, true, true)
      for (const [ev, mode] of [
        ['SessionStart', 'inject'],
        ['PreCompact', 'save'],
      ] as const) {
        const cmd = w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string
        expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${board(w)}'`)
        expect(cmd).toContain(` ${mode} `)
      }
      expect(w.settings.permissions.allow).toBeUndefined()
      expect(w.settings.permissions.deny).toContain(`Edit(/${w.agentDir}/**)`)
      expect((w.p as { launch: { env: Record<string, string> } }).launch.env.TALOS_APP_THREAD_STATE).toBe('1')
    },
  )
  onCaseExactTmp('a rooted lead passes with its board; the same table is refused without one, or with another', () => {
    const w = start(true, true, true)
    expect(() => rootedHookOnly(w.settings as unknown as Record<string, unknown>, trustedFor(w, true))).not.toThrow()
    refused(w.settings, trustedFor(w, false))
    const t = trustedFor(w, true)
    refused(w.settings, { ...t, state: { ...t.state, board: `${w.folder}/elsewhere/BOARD.md` } })
  })
  onCaseExactTmp('an altered or removed board env in a lead’s command is refused', () => {
    const w = start(true, true, true)
    const t = trustedFor(w, true)
    const swap = (edit: (c: string) => string) => {
      const s = settingsOf(w)
      for (const ev of ['SessionStart', 'PreCompact'])
        for (const e of s.hooks[ev] ?? []) for (const h of e.hooks) h.command = edit(h.command)
      return s
    }
    refused(
      swap((c) => c.replace(board(w), `${w.agentDir}/BOARD.md`)),
      t,
    )
    refused(
      swap((c) => c.replace(`TALOS_APP_THREAD_BOARD='${board(w)}' `, '')),
      t,
    )
  })
  onCaseExactTmp('a board added to a thread that is not a lead is refused (no marker, none derived)', () => {
    const w = start(true, true, false)
    const s = settingsOf(w)
    for (const ev of ['SessionStart', 'PreCompact'])
      for (const e of s.hooks[ev] ?? [])
        for (const h of e.hooks)
          h.command = h.command.replace(
            'TALOS_APP_WORKER_THREAD',
            `TALOS_APP_THREAD_BOARD='${board(w)}' TALOS_APP_WORKER_THREAD`,
          )
    refused(s, trustedFor(w, false))
    expect(w.settings.hooks.SessionStart?.[0]?.hooks[0]?.command).not.toContain('TALOS_APP_THREAD_BOARD')
  })
})

describe('a rooted sub-thread in its lead’s folder: its own state file beside it, never the lead’s BOARD.md', () => {
  onCaseExactTmp('both hooks name <folder>/.talos-threads/<id>.state.md; the validator takes that and no other', () => {
    const w = start(true, true, true, JSON.stringify({ thread: 'boss', protect: ['/x'] }))
    const file = `${w.folder}/.talos-threads/trip.state.md`
    for (const ev of ['SessionStart', 'PreCompact']) {
      const cmd = w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string
      expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${file}'`)
      expect(cmd).not.toContain('BOARD.md')
    }
    expect(existsSync(file)).toBe(true)
    expect(w.settings.permissions.allow).toBeUndefined()
    const fixed = {
      talosHome: w.talosHome,
      home: w.userHome,
      thread: 'trip',
      folder: w.folder,
      folderHooksCount: true,
      rooted: true as const,
    }
    const script = join(w.hooks, 'permission-relay.py')
    const trusted = (board: string) => ({
      dir: rootedHookDir() as string,
      script,
      command: permissionHookCommand(script, py, fixed),
      statusLine: w.settings.statusLine.command,
      state: { python: py, fixed, agentDir: w.agentDir, board },
    })
    expect(() => rootedHookOnly(w.settings as unknown as Record<string, unknown>, trusted(file))).not.toThrow()
    expect(() =>
      rootedHookOnly(w.settings as unknown as Record<string, unknown>, trusted(`${w.folder}/BOARD.md`)),
    ).toThrow(WorkerSpecRefused)
  })
})

describe('a rooted sub-thread with an older kit hook (no talos-threads capability) shares the lead BOARD.md, as before', () => {
  onCaseExactTmp('both hooks name <folder>/BOARD.md and no state file is made', () => {
    const w = start(true, true, true, JSON.stringify({ thread: 'boss', protect: ['/x'] }), true)
    for (const ev of ['SessionStart', 'PreCompact']) {
      const cmd = w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string
      expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${w.folder}/BOARD.md'`)
    }
    expect(existsSync(`${w.folder}/.talos-threads`)).toBe(false)
  })
})
