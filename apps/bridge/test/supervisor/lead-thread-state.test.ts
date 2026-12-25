// A lead (light or sandbox) cannot Edit threads/<id>.state.md: its fence denies Edit under the agent folder, and a deny beats an
// allow. The fence stays whole; the lead's continuity file is its own BOARD.md instead. The planner knows a lead by the marker
// `lead init` writes in its folder. Real planner, temp folders, the generated hook run for real.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { initLeadFolder } from '../../src/lead/init.ts'
import { leadSettings } from '../../src/lead/settings.ts'
import { carriedFenceFolder } from '../../src/supervisor/state-fence.ts'
import { leadBoardPath, stateHome } from '../../src/supervisor/thread-state-seed.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { sessionSettingsFolders } from '../../src/worker/project-settings.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'
import { names, ruleHome, rulePath, ruleTool } from './rule-matcher.ts'

const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))
afterAll(cleanupReleases)

// skip: the fence refuses a case-folding temp folder (a Mac's), as in the other launch tests
const onCaseExactTmp = it.skipIf(foldsCase(realpathSync(tmpdir())))
const py = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Settings = {
  hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
  permissions: { allow?: string[]; deny: string[] }
}

/** One start of thread `trip` in a folder of its own: a lead (marker, fence, BOARD.md) or a plain thread folder. */
function start(o: {
  lead: boolean
  profile?: 'light' | 'sandbox'
  marker?: string | null
  kit?: string
  audits?: Array<[string, unknown]>
  /** The thread's folder, relative to the home (default: the lead's own, `trip`). */
  cwdRel?: string
  /** The lead's folder is a git root. */
  git?: boolean
  /** A sub-thread of the lead with a folder of its own outside the lead's (parentCwd = the lead's folder). */
  parent?: boolean
  /** The lead's settings carry exactly these deny rules (hand-written), not the fence lead init makes. */
  rawDeny?: (agentDir: string) => string[]
  /** The lead's fence also protects the thread's own folder (lead init --protect). */
  leadProtectsThread?: boolean
  /** The thread's own folder holds a lead fence of its own (plain, or one that also protects the lead's folder). */
  threadFence?: 'plain' | 'protects-lead'
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-state-')))
  dirs.push(root)
  const userHome = join(root, 'home')
  ruleHome.value = userHome
  const agentDir = join(userHome, 'agent')
  const talosHome = join(userHome, '.talos')
  const lead = join(userHome, 'trip')
  const folder = join(userHome, o.cwdRel ?? 'trip')
  for (const d of [agentDir, talosHome, lead, folder, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
  if (o.git) mkdirSync(join(lead, '.git'))
  writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
  if (o.lead) {
    const fence = o.rawDeny
      ? { permissions: { deny: o.rawDeny(agentDir) } }
      : leadSettings({
          agentDir,
          talosHome,
          home: userHome,
          claudeDir: join(userHome, '.claude'),
          folder: lead,
          profile: o.profile ?? 'light',
          ...(o.leadProtectsThread ? { protect: [folder] } : {}),
        })
    mkdirSync(join(lead, '.claude'), { recursive: true })
    writeFileSync(join(lead, '.claude', 'settings.json'), JSON.stringify(fence))
    if (o.marker !== null)
      writeFileSync(
        join(lead, '.talos-lead'),
        o.marker ?? JSON.stringify({ thread: 'trip', protect: [agentDir, talosHome] }),
      )
    writeFileSync(join(lead, 'BOARD.md'), '# Board\n- ship the ferry plan\n')
  }
  if (o.threadFence) {
    const own = leadSettings({
      agentDir,
      talosHome,
      home: userHome,
      claudeDir: join(userHome, '.claude'),
      folder,
      profile: 'light',
      ...(o.threadFence === 'protects-lead' ? { protect: [lead] } : {}),
    })
    mkdirSync(join(folder, '.claude'), { recursive: true })
    writeFileSync(join(folder, '.claude', 'settings.json'), JSON.stringify(own))
  }
  const planner = workerPlanner({
    threadFolders: () => [],
    kitVendor: o.kit ?? sealedRelease(),
    audit: (event: string, fields: unknown) => o.audits?.push([event, fields]),
    talosHome,
    userHome,
    agentDir,
    claudeDir: join(userHome, '.claude'),
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => ['--permission-mode=default'],
    managedDir: join(tmpdir(), 'talos-test-no-managed-settings'),
    resolvePython: () => py,
  })
  const p = planner({
    thread: {
      id: 'trip',
      cwd: folder,
      model: 'inherit',
      effort: null,
      parentCwd: o.parent ? lead : null,
      name: 'Trip',
      ...(o.parent ? { sub: { parentId: 'boss', ownCwd: true, refusal: null, unreadable: {} } } : {}),
    },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
  })
  if ('refused' in p) throw new Error(p.refused.detail)
  const settings = JSON.parse(readFileSync(join(talosHome, 'workers', 'trip', 'settings.json'), 'utf8')) as Settings
  const prompt = readFileSync(join(talosHome, 'workers', 'trip', 'system-prompt.md'), 'utf8')
  return { p, settings, prompt, agentDir, folder, leadFolder: lead, talosHome, userHome, root }
}

const denied = (deny: string[], tool: string, path: string) =>
  deny.some((r) => r.startsWith(`${ruleTool(tool)}(`) && names(rulePath(r), path))

for (const profile of ['light', 'sandbox'] as const)
  describe(`a ${profile} lead`, () => {
    onCaseExactTmp('keeps its fence whole: its own state file stays denied, BOARD.md is not', () => {
      const w = start({ lead: true, profile })
      const deny = w.settings.permissions.deny
      const state = `${w.agentDir}/threads/trip.state.md`
      for (const tool of ['Edit', 'Write']) {
        expect(denied(deny, tool, state), `${tool} state file`).toBe(true)
        expect(denied(deny, tool, `${w.agentDir}/CLAUDE.md`)).toBe(true)
        expect(denied(deny, tool, `${w.folder}/BOARD.md`), `${tool} BOARD.md`).toBe(false)
      }
      // and it gets no allow rule for the file it cannot use (the shared-notes rules every thread in its own folder gets are fine)
      expect((w.settings.permissions.allow ?? []).filter((r) => r.includes('state.md'))).toEqual([])
      expect(deny.filter((r) => r.includes('state.md'))).toEqual([])
    })
    onCaseExactTmp(
      'its state is BOARD.md: the preamble names it by its absolute path, and no state file is seeded',
      () => {
        const w = start({ lead: true, profile })
        expect(w.prompt).toContain(`Keep ${w.folder}/BOARD.md current (under 8,000 characters)`)
        expect(w.prompt).not.toContain('state.md')
        expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
      },
    )
    onCaseExactTmp('SessionStart and PreCompact bring BOARD.md back (the generated hook, run for real)', () => {
      const w = start({ lead: true, profile })
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-home-')))
      dirs.push(home)
      const run = (command: string, stdin: string) =>
        spawnSync('/bin/sh', ['-c', command], {
          input: stdin,
          cwd: w.folder,
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin', HOME: home, XDG_STATE_HOME: join(home, 'state') },
        })
      const inject = w.settings.hooks.SessionStart?.[0]?.hooks[0]?.command as string
      const save = w.settings.hooks.PreCompact?.[0]?.hooks[0]?.command as string
      const first = run(inject, '{"source":"startup"}')
      expect(first.status).toBe(0)
      const ctx = JSON.parse(first.stdout).hookSpecificOutput.additionalContext as string
      expect(ctx).toContain('ship the ferry plan')
      expect(ctx).toContain('BOARD.md')
      expect(ctx).not.toContain('threads/trip.state.md')
      expect(run(save, '{"session_id":"s1"}').status).toBe(0)
      const after = run(inject, '{"source":"compact"}')
      expect(JSON.parse(after.stdout).hookSpecificOutput.additionalContext).toContain('ship the ferry plan')
    })
  })

/** An agent folder and a lead folder at `lead` (relative to the temp root), marker written there. */
function lay(lead: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-board-')))
  dirs.push(root)
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const folder = join(root, lead)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '.talos-lead'), JSON.stringify({ thread: 'trip' }))
  return { root, agentDir, folder }
}
describe('a lead marker in or under the agent folder is no lead (the Mac twin: ThreadStateSeed.leadBoard)', () => {
  onCaseExactTmp('a marker in the agent folder, or in agent/sub, names no board', () => {
    const w = lay('agent')
    expect(leadBoardPath(w.agentDir, w.agentDir, 'trip')).toBeNull()
    const sub = lay('agent/sub')
    expect(leadBoardPath(sub.folder, sub.agentDir, 'trip')).toBeNull()
  })
  onCaseExactTmp('a link into the agent folder names no board', () => {
    const w = lay('agent/sub')
    const via = join(w.root, 'via')
    symlinkSync(w.folder, via)
    expect(leadBoardPath(via, w.agentDir, 'trip')).toBeNull()
    const viaAgent = join(w.root, 'via-agent')
    symlinkSync(w.agentDir, viaAgent)
    expect(leadBoardPath(join(viaAgent, 'sub'), w.agentDir, 'trip')).toBeNull()
    // and the agent folder given through a link
    expect(leadBoardPath(w.folder, viaAgent, 'trip')).toBeNull()
  })
})

describe('a thread is a lead only when the marker names it', () => {
  const sharedFile = (w: { folder: string }) => join(w.folder, '.talos-threads', 'trip.state.md')
  const hookCommands = (w: ReturnType<typeof start>) =>
    ['SessionStart', 'PreCompact'].map((ev) => w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string)
  /** The generated hook run for real in the thread's folder, with a home of its own. */
  const runHook = (w: ReturnType<typeof start>, command: string, stdin: string) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-home-')))
    dirs.push(home)
    return spawnSync('/bin/sh', ['-c', command], {
      input: stdin,
      cwd: w.folder,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, XDG_STATE_HOME: join(home, 'state') },
    })
  }
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })

  onCaseExactTmp(
    'a sub-thread sharing the lead folder keeps its state in <folder>/.talos-threads, outside the fence',
    () => {
      // the marker names the lead ("boss"); the thread being started is "trip", in the same folder, under the lead's fence
      const w = start({ lead: true, marker: boss })
      const file = sharedFile(w)
      expect(existsSync(file)).toBe(true)
      expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
      const deny = w.settings.permissions.deny
      for (const tool of ['Edit', 'Write', 'Read']) {
        expect(denied(deny, tool, file), `${tool} of its state file`).toBe(false)
        expect(denied(deny, tool, `${w.agentDir}/CLAUDE.md`), `${tool} in the agent folder`).toBe(true)
        expect(denied(deny, tool, `${w.agentDir}/threads/trip.state.md`), `${tool} the old place`).toBe(true)
      }
      expect(w.settings.permissions.allow).toContain(`Edit(/${file})`)
      expect(w.settings.permissions.allow?.filter((r) => r.includes('/threads/trip.state.md'))).toEqual([])
      expect(w.prompt).toContain(`Keep ${file} current (under 8,000 characters)`)
      expect(w.prompt).not.toContain('BOARD.md')
    },
  )
  onCaseExactTmp(
    'its SessionStart and PreCompact hooks name that file, never BOARD.md, and inject it (run for real)',
    () => {
      const w = start({ lead: true, marker: boss })
      const file = sharedFile(w)
      for (const cmd of hookCommands(w)) {
        expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${file}'`)
        expect(cmd).not.toContain('BOARD.md')
      }
      writeFileSync(file, '# state\n- sub notes xyz\n')
      const out = runHook(w, hookCommands(w)[0] as string, '{"source":"startup"}')
      expect(out.status).toBe(0)
      const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string
      expect(ctx).toContain('sub notes xyz')
      expect(ctx).toContain('.talos-threads/trip.state.md')
      expect(ctx).not.toContain('ferry')
      expect(runHook(w, hookCommands(w)[1] as string, '{"session_id":"s1"}').status).toBe(0)
    },
  )
  for (const [what, marker] of [
    ['no thread field', '{"protect":["/x"]}'],
    ['a thread that is not text', '{"thread":7}'],
    ['a thread list', '{"thread":["trip"]}'],
    ['not JSON', 'trip'],
    ['an empty file', ''],
    ['a JSON array', '["trip"]'],
    ['null', 'null'],
  ] as const)
    onCaseExactTmp(`a marker with ${what} makes no lead: no BOARD.md, the state kept beside it`, () => {
      const w = start({ lead: true, marker })
      expect(existsSync(sharedFile(w))).toBe(true)
      expect(w.prompt).not.toContain('BOARD.md')
      for (const cmd of hookCommands(w)) expect(cmd).not.toContain('BOARD.md')
      const l = lay('trip')
      writeFileSync(join(l.folder, '.talos-lead'), marker)
      expect(leadBoardPath(l.folder, l.agentDir, 'trip')).toBeNull()
    })
  onCaseExactTmp('a marker over 4 KiB, a linked marker and a marker that is a FIFO make no lead', () => {
    const big = lay('trip')
    writeFileSync(join(big.folder, '.talos-lead'), JSON.stringify({ thread: 'trip', pad: 'x'.repeat(5000) }))
    expect(leadBoardPath(big.folder, big.agentDir, 'trip')).toBeNull()
    const linked = lay('trip')
    writeFileSync(join(linked.root, 'real-marker'), JSON.stringify({ thread: 'trip' }))
    rmSync(join(linked.folder, '.talos-lead'))
    symlinkSync(join(linked.root, 'real-marker'), join(linked.folder, '.talos-lead'))
    expect(leadBoardPath(linked.folder, linked.agentDir, 'trip')).toBeNull()
    const fifo = lay('trip')
    rmSync(join(fifo.folder, '.talos-lead'))
    expect(spawnSync('mkfifo', [join(fifo.folder, '.talos-lead')]).status).toBe(0)
    expect(leadBoardPath(fifo.folder, fifo.agentDir, 'trip')).toBeNull()
  })
})

describe('an older kit thread-state hook (no talos-threads capability): the sub-thread shares the lead BOARD.md, as before', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  const hookCommands = (w: ReturnType<typeof start>) =>
    ['SessionStart', 'PreCompact'].map((ev) => w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string)
  const old = () => sealedRelease({ fresh: true, noCaps: true })

  it('a FIFO or a folder named .talos-lead is no marker (the descriptor must be a regular file)', () => {
    for (const make of [(p: string) => expect(spawnSync('mkfifo', [p]).status).toBe(0), (p: string) => mkdirSync(p)]) {
      const l = lay('trip')
      rmSync(join(l.folder, '.talos-lead'))
      make(join(l.folder, '.talos-lead'))
      expect(stateHome(l.folder, l.agentDir, 'trip').kind).toBe('agent')
    }
  })
})

describe('the state home follows the fence the thread will carry, not only its own folder', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  const home = (w: { leadFolder: string }) => join(w.leadFolder, '.talos-threads', 'trip.state.md')
  const hookCommands = (w: ReturnType<typeof start>) =>
    ['SessionStart', 'PreCompact'].map((ev) => w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string)
  const runHook = (w: ReturnType<typeof start>, command: string, stdin: string) => {
    const h = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-home-')))
    dirs.push(h)
    return spawnSync('/bin/sh', ['-c', command], {
      input: stdin,
      cwd: w.folder,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: h, XDG_STATE_HOME: join(h, 'state') },
    })
  }
  /** Everything the brief asks of a layout: the file is outside every carried deny, the agent folder still inside, and the seed, the allow rule, the preamble and the hook all name it. */
  const expectHome = (w: ReturnType<typeof start>) => {
    const file = home(w)
    expect(existsSync(file)).toBe(true)
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
    const deny = w.settings.permissions.deny
    for (const tool of ['Edit', 'Write', 'Read']) {
      expect(denied(deny, tool, file), `${tool} of its state file`).toBe(false)
      expect(denied(deny, tool, `${w.agentDir}/CLAUDE.md`), `${tool} in the agent folder`).toBe(true)
    }
    expect(w.settings.permissions.allow).toContain(`Edit(/${file})`)
    expect(w.settings.permissions.allow?.filter((r) => r.includes('/threads/trip.state.md'))).toEqual([])
    expect(w.prompt).toContain(`Keep ${file} current (under 8,000 characters)`)
    expect(w.prompt).not.toContain('BOARD.md')
    for (const cmd of hookCommands(w)) {
      expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${file}'`)
      expect(cmd).not.toContain('BOARD.md')
    }
    writeFileSync(file, '# state\n- layout note xyz\n')
    const out = runHook(w, hookCommands(w)[0] as string, '{"source":"startup"}')
    expect(out.status).toBe(0)
    const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string
    expect(ctx).toContain('layout note xyz')
    expect(ctx).not.toContain('ferry')
  }

  onCaseExactTmp('a sub-thread in a SUBFOLDER of a lead that is a git root: .talos-threads in the lead folder', () => {
    expectHome(start({ lead: true, marker: boss, cwdRel: 'trip/sub', git: true }))
  })
  onCaseExactTmp(
    'a sub-thread with a SEPARATE folder and parentCwd at the lead: .talos-threads in the lead folder',
    () => {
      expectHome(start({ lead: true, marker: boss, cwdRel: 'other', parent: true }))
    },
  )
})

describe('the state home of a thread in a linked worktree', () => {
  type Rules = Record<string, string[]>
  /** A checkout, its linked worktrees `own` and `trip`, and an agent folder that is on its own or (`agentIsMain`) is the checkout. */
  const linked = (agentIsMain = false) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-worktree-')))
    dirs.push(root)
    const [main, own, trip] = ['checkout', 'own', 'trip'].map((d) => join(root, d)) as [string, string, string]
    const agentDir = agentIsMain ? main : join(root, 'agent')
    mkdirSync(agentDir, { recursive: true })
    for (const wt of [own, trip]) {
      const admin = join(main, '.git', 'worktrees', wt === own ? 'own' : 'trip')
      for (const d of [admin, wt]) mkdirSync(d, { recursive: true })
      writeFileSync(join(admin, 'commondir'), '../..\n')
      writeFileSync(join(wt, '.git'), `gitdir: ${admin}\n`)
    }
    /** Where the state file of a thread in `cwd` goes, with these deny rules by folder. */
    const where = (cwd: string, parent: string | null, deny: Rules) => {
      for (const d of [main, own, trip, agentDir]) {
        mkdirSync(join(d, '.claude'), { recursive: true })
        writeFileSync(
          join(d, '.claude', 'settings.local.json'),
          JSON.stringify({ permissions: { deny: deny[d] ?? [] } }),
        )
      }
      const found = sessionSettingsFolders(cwd, agentDir)
      if ('problem' in found) throw new Error(found.problem)
      return carriedFenceFolder(found.folders, parent, agentDir, 'trip', root)
    }
    return { root, main, own, trip, agentDir, fence: [`Edit(/${agentDir}/**)`], where }
  }
  const refused = { refused: expect.stringContaining('cannot be placed') }
  // each form of rule that names <folder>/.talos-threads/trip.state.md from the folder it is anchored at
  const FORMS = [
    'Edit(*.md)',
    'Edit(/.talos-threads/**)',
    'Edit(./.talos-threads/*.md)',
    'Edit(.talos-threads/)',
    'Read(**/trip.state.md)',
  ]

  onCaseExactTmp('a main checkout rule that denies the worktree’s state file refuses', () => {
    const l = linked()
    expect(l.where(l.own, null, { [l.own]: l.fence })).toBe(l.own)
    for (const r of FORMS) expect(l.where(l.own, null, { [l.own]: l.fence, [l.main]: [r] }), r).toMatchObject(refused)
    // a rule that names something else there changes nothing
    expect(l.where(l.own, null, { [l.own]: l.fence, [l.main]: ['Edit(/docs/**)'] })).toBe(l.own)
  })
})

describe('which settings file carries a lead fence (decides whether a git-root subfolder carries it)', () => {
  onCaseExactTmp('lead init writes the fence to .claude/settings.json and never to settings.local.json', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-init-')))
    dirs.push(root)
    const home = join(root, 'home')
    const agentDir = join(home, 'agent')
    const talosHome = join(home, '.talos')
    const folder = join(home, 'boss')
    for (const d of [agentDir, talosHome, join(home, '.claude')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(agentDir, 'CLAUDE.md'), '# agent')
    initLeadFolder({
      threadId: 'boss',
      threadName: 'Boss',
      folder,
      agentDir,
      talosHome,
      home,
      claudeDir: join(home, '.claude'),
    })
    const shared = JSON.parse(readFileSync(join(folder, '.claude', 'settings.json'), 'utf8')) as Settings
    expect(shared.permissions.deny).toContain(`Edit(/${agentDir}/**)`)
    expect(existsSync(join(folder, '.claude', 'settings.local.json'))).toBe(false)
  })
})

describe('the first fence folder whose .talos-threads no carried deny names', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  onCaseExactTmp('every candidate protected by another: the start is refused plainly', () => {
    expect(() =>
      start({
        lead: true,
        marker: boss,
        cwdRel: 'other',
        parent: true,
        threadFence: 'protects-lead',
        leadProtectsThread: true,
      }),
    ).toThrow(/\.talos-threads/)
  })
})

describe('an older kit hook: the borrowed BOARD.md is allowed, checked, and only for a real lead folder', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  const old = () => sealedRelease({ fresh: true, noCaps: true })
  onCaseExactTmp('a carried deny of <lead folder>/BOARD.md refuses the start plainly (it is the target)', () => {
    expect(() =>
      start({
        lead: true,
        marker: boss,
        kit: old(),
        cwdRel: 'trip/sub',
        git: true,
        rawDeny: (a) => [`Edit(/${a}/**)`, `Read(/${a}/**)`, `Edit(/${dirname(a)}/trip/BOARD.md)`],
      }),
    ).toThrow(/BOARD\.md/)
  })
})
