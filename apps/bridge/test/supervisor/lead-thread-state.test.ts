// A lead (light or sandbox) cannot Edit threads/<id>.state.md: its fence denies Edit under the agent folder, and a deny beats an
// allow. The fence stays whole; the lead's continuity file is its own BOARD.md instead. The planner knows a lead by the marker
// `lead init` writes in its folder. Real planner, temp folders, the generated hook run for real.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { leadSettings } from '../../src/lead/settings.ts'
import { carriedFenceFolder } from '../../src/supervisor/state-fence.ts'
import { leadBoardPath } from '../../src/supervisor/thread-state-seed.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { sessionSettingsFolders } from '../../src/worker/project-settings.ts'
import { testTempDir } from '../temp-dirs.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'
import { names, ruleHome, rulePath, ruleTool } from './rule-matcher.ts'

const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))
afterAll(cleanupReleases)

// a Mac's temp folder folds case, which a pane's plan refuses: here the probe says it does not
const realStat = fsProbe.stat
beforeEach(() => {
  fsProbe.stat = () => null
})
afterEach(() => {
  fsProbe.stat = realStat
})
const py = Bun.which('python3') ?? '/usr/bin/python3'

type Settings = {
  hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
  permissions: { allow?: string[]; deny: string[] }
}

/** One start of thread `trip` in a folder of its own: a lead (marker, fence, BOARD.md) or a plain thread folder. */
function start(o: { profile?: 'light' | 'sandbox'; marker?: string }) {
  const root = realpathSync(testTempDir('talos-lead-state-'))
  const userHome = join(root, 'home')
  ruleHome.value = userHome
  const agentDir = join(userHome, 'agent')
  const talosHome = join(userHome, '.talos')
  const lead = join(userHome, 'trip')
  const folder = lead
  for (const d of [agentDir, talosHome, lead, folder, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
  const fence = leadSettings({
    agentDir,
    talosHome,
    home: userHome,
    claudeDir: join(userHome, '.claude'),
    folder: lead,
    profile: o.profile ?? 'light',
  })
  mkdirSync(join(lead, '.claude'), { recursive: true })
  writeFileSync(join(lead, '.claude', 'settings.json'), JSON.stringify(fence))
  writeFileSync(
    join(lead, '.talos-lead'),
    o.marker ?? JSON.stringify({ thread: 'trip', protect: [agentDir, talosHome] }),
  )
  writeFileSync(join(lead, 'BOARD.md'), '# Board\n- ship the ferry plan\n')
  const planner = workerPlanner({
    threadFolders: () => [],
    kitVendor: sealedRelease(),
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
      parentCwd: null,
      name: 'Trip',
    },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
  })
  if ('refused' in p) throw new Error(p.refused.detail)
  const settings = JSON.parse(readFileSync(join(talosHome, 'workers', 'trip', 'settings.json'), 'utf8')) as Settings
  return { settings, agentDir, folder }
}

const denied = (deny: string[], tool: string, path: string) =>
  deny.some((r) => r.startsWith(`${ruleTool(tool)}(`) && names(rulePath(r), path))

for (const profile of ['light', 'sandbox'] as const)
  describe(`a ${profile} lead`, () => {
    it('keeps its fence whole: its own state file stays denied, BOARD.md is not', () => {
      const w = start({ profile })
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
  })

/** An agent folder and a lead folder at `lead` (relative to the temp root), marker written there. */
function lay(lead: string) {
  const root = realpathSync(testTempDir('talos-lead-board-'))
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const folder = join(root, lead)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '.talos-lead'), JSON.stringify({ thread: 'trip' }))
  return { root, agentDir, folder }
}
describe('a lead marker in or under the agent folder is no lead (the Mac twin: ThreadStateSeed.leadBoard)', () => {
  it('a link into the agent folder names no board', () => {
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
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })

  it('a sub-thread sharing the lead folder keeps its state in <folder>/.talos-threads, outside the fence', () => {
    // the marker names the lead ("boss"); the thread being started is "trip", in the same folder, under the lead's fence
    const w = start({ marker: boss })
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
  })
})

describe('the state home of a thread in a linked worktree', () => {
  type Rules = Record<string, string[]>
  /** A checkout, its linked worktrees `own` and `trip`, and an agent folder that is on its own or (`agentIsMain`) is the checkout. */
  const linked = (agentIsMain = false) => {
    const root = realpathSync(testTempDir('talos-lead-worktree-'))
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

  it('a main checkout rule that denies the worktree’s state file refuses', () => {
    const l = linked()
    expect(l.where(l.own, null, { [l.own]: l.fence })).toBe(l.own)
    for (const r of FORMS) expect(l.where(l.own, null, { [l.own]: l.fence, [l.main]: [r] }), r).toMatchObject(refused)
    // a rule that names something else there changes nothing
    expect(l.where(l.own, null, { [l.own]: l.fence, [l.main]: ['Edit(/docs/**)'] })).toBe(l.own)
  })
})
