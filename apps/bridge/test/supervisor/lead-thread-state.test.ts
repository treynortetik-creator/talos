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
import { leadBoardPath, stateHome } from '../../src/supervisor/thread-state-seed.ts'
import { hookCaps, hookSharedState, PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'
import { allowed, names, ruleHome, rulePath, ruleTool } from './rule-matcher.ts'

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
        expect(w.prompt).toContain(`Keep ${w.folder}/BOARD.md current the same turn`)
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

describe('a thread that is not a lead is unchanged', () => {
  onCaseExactTmp('state file seeded, allow rule for it, the absolute path in its preamble', () => {
    const w = start({ lead: false })
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(true)
    expect(w.settings.permissions.allow).toContain(`Edit(/${w.agentDir}/threads/trip.state.md)`)
    expect(w.prompt).toContain(`Keep ${w.agentDir}/threads/trip.state.md current the same turn`)
    expect(w.settings.hooks.SessionStart?.[0]?.hooks[0]?.command).not.toContain('TALOS_APP_THREAD_BOARD')
  })
  onCaseExactTmp('a BOARD.md beside it without the lead marker changes nothing', () => {
    const w = start({ lead: false })
    expect(w.prompt).not.toContain('BOARD.md')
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
  onCaseExactTmp('a marker outside the agent folder still names its BOARD.md', () => {
    const w = lay('trip')
    expect(leadBoardPath(w.folder, w.agentDir, 'trip')).toBe(join(w.folder, 'BOARD.md'))
    // a sibling that only shares the name prefix is outside
    const near = lay('agent-notes')
    expect(leadBoardPath(near.folder, near.agentDir, 'trip')).toBe(join(near.folder, 'BOARD.md'))
  })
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
  onCaseExactTmp('a .. path that resolves inside the agent folder names no board', () => {
    const w = lay('agent/sub')
    mkdirSync(join(w.root, 'elsewhere'))
    expect(leadBoardPath(join(w.root, 'elsewhere', '..', 'agent', 'sub'), w.agentDir, 'trip')).toBeNull()
    // the same walk that ends outside is a lead
    const out = lay('trip')
    mkdirSync(join(out.folder, 'x'))
    expect(leadBoardPath(join(out.folder, 'x', '..'), out.agentDir, 'trip')).toBe(
      join(out.folder, 'x', '..', 'BOARD.md'),
    )
  })
  it('a letter-case variant of the agent folder names no board where the file system folds case', () => {
    const w = lay('agent/sub')
    const variant = join(w.root, 'AGENT', 'sub')
    if (!existsSync(variant)) return // case-exact temp folder: nothing to check
    expect(leadBoardPath(variant, w.agentDir, 'trip')).toBeNull()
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
      expect(w.prompt).toContain(`Keep ${file} current the same turn`)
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
  onCaseExactTmp('the lead itself still gets BOARD.md, named in both hook commands, and no state file', () => {
    const w = start({ lead: true })
    expect(w.prompt).toContain(`Keep ${w.folder}/BOARD.md current the same turn`)
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
    expect(existsSync(sharedFile(w))).toBe(false)
    for (const cmd of hookCommands(w)) expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${w.folder}/BOARD.md'`)
  })
  onCaseExactTmp(
    'a thread in a folder without a lead marker keeps threads/<id>.state.md and no board in its hooks',
    () => {
      const w = start({ lead: false })
      for (const cmd of hookCommands(w)) expect(cmd).not.toContain('TALOS_APP_THREAD_BOARD')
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
  onCaseExactTmp('an agent folder that cannot be resolved is no lead (the inside check cannot be made)', () => {
    const w = lay('trip')
    expect(leadBoardPath(w.folder, join(w.root, 'no-such-agent'), 'trip')).toBeNull()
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

  onCaseExactTmp('no .talos-threads file or rule, BOARD.md in the preamble and hooks, one audit line', () => {
    const audits: Array<[string, unknown]> = []
    const w = start({ lead: true, marker: boss, kit: old(), audits })
    expect(existsSync(join(w.folder, '.talos-threads'))).toBe(false)
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
    expect((w.settings.permissions.allow ?? []).filter((r) => r.includes('state.md'))).toEqual([])
    expect(w.prompt).toContain(`Keep ${w.folder}/BOARD.md current the same turn`)
    for (const cmd of hookCommands(w)) expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${w.folder}/BOARD.md'`)
    const lines = audits.filter(([e]) => e === 'worker_state_shared_fallback')
    expect(lines).toHaveLength(1)
    expect(JSON.stringify(lines[0]?.[1])).toContain('trip')
  })
  onCaseExactTmp('the lead itself and a plain thread are the same with an older hook, with no audit line', () => {
    const audits: Array<[string, unknown]> = []
    const lead = start({ lead: true, kit: old(), audits })
    expect(lead.prompt).toContain(`Keep ${lead.folder}/BOARD.md current the same turn`)
    const plain = start({ lead: false, kit: old(), audits })
    expect(existsSync(join(plain.agentDir, 'threads', 'trip.state.md'))).toBe(true)
    expect(audits.filter(([e]) => e === 'worker_state_shared_fallback')).toEqual([])
  })
  onCaseExactTmp('the current kit hook gets .talos-threads and no audit line', () => {
    const audits: Array<[string, unknown]> = []
    const w = start({ lead: true, marker: boss, audits })
    expect(existsSync(join(w.folder, '.talos-threads', 'trip.state.md'))).toBe(true)
    expect(audits.filter(([e]) => e === 'worker_state_shared_fallback')).toEqual([])
  })
  it('the capability is a `# talos-hook-caps:` line near the top of the hook, listing talos-threads', () => {
    const real = readFileSync(join(import.meta.dir, '../../../../kit/hooks/thread-state.py'))
    expect(hookCaps(real)).toContain('talos-threads')
    expect(hookSharedState({ 'thread-state.py': real })).toBe(true)
    const caps = (line: string, pad = 0) =>
      Buffer.from(`#!/usr/bin/env python3\n${'#\n'.repeat(pad)}${line}\n"""x"""\n`)
    expect(hookCaps(caps('# talos-hook-caps: other, talos-threads'))).toEqual(['other', 'talos-threads'])
    expect(hookCaps(caps('# talos-hook-caps: other'))).toEqual(['other'])
    expect(hookCaps(caps('# talos-hook-caps: talos-threadsX'))).not.toContain('talos-threads')
    // far down the file, or not at the start of a line, is not the marker
    expect(hookCaps(caps('# talos-hook-caps: talos-threads', 60))).toEqual([])
    expect(hookCaps(caps('x = 1  # talos-hook-caps: talos-threads'))).toEqual([])
    expect(hookCaps(Buffer.from('print(1)\n'))).toEqual([])
    expect(hookSharedState({ 'thread-state.py': Buffer.from('print(1)\n') })).toBe(false)
  })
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
    expect(w.prompt).toContain(`Keep ${file} current the same turn`)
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
  onCaseExactTmp('a separate folder under a git-root lead inside the lead tree is the same', () => {
    expectHome(start({ lead: true, marker: boss, cwdRel: 'trip/deep/er', git: true, parent: true }))
  })
  onCaseExactTmp('the lead itself and a thread in the lead folder are unchanged', () => {
    const lead = start({ lead: true, git: true })
    expect(lead.prompt).toContain(`Keep ${lead.folder}/BOARD.md current the same turn`)
    const own = start({ lead: true, marker: boss, git: true })
    expect(existsSync(home(own))).toBe(true)
    expect(own.prompt).toContain(`Keep ${home(own)} current the same turn`)
  })
  onCaseExactTmp('a subfolder that carries no lead fence (no git root there) keeps threads/<id>.state.md', () => {
    const w = start({ lead: true, marker: boss, cwdRel: 'trip/sub' })
    expect(denied(w.settings.permissions.deny, 'Edit', `${w.agentDir}/threads/trip.state.md`)).toBe(false)
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(true)
    expect(existsSync(home(w))).toBe(false)
  })
  onCaseExactTmp('a separate folder whose parent is no lead keeps threads/<id>.state.md', () => {
    const w = start({ lead: false, cwdRel: 'other', parent: true })
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(true)
    expect(existsSync(home(w))).toBe(false)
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
  onCaseExactTmp(
    'the carried fence of a git-root lead is read from its settings.json too: the state home is outside it',
    () => {
      // pinned as the planner behaves today: a git root's settings.json rules ARE copied into the session, so the state file
      // cannot stay under the agent folder (the deny is in the built settings); see the lead-fence-home report
      const w = start({ lead: true, marker: JSON.stringify({ thread: 'boss' }), cwdRel: 'trip/sub', git: true })
      expect(denied(w.settings.permissions.deny, 'Edit', `${w.agentDir}/threads/trip.state.md`)).toBe(true)
      expect(existsSync(join(w.leadFolder, '.talos-threads', 'trip.state.md'))).toBe(true)
    },
  )
})

describe('an older kit hook with a carried lead fence names the carried lead folder BOARD.md (the audit line is true)', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  const old = () => sealedRelease({ fresh: true, noCaps: true })
  const hookCommands = (w: ReturnType<typeof start>) =>
    ['SessionStart', 'PreCompact'].map((ev) => w.settings.hooks[ev]?.[0]?.hooks[0]?.command as string)
  for (const [what, layout] of [
    ['a subfolder of a git-root lead', { cwdRel: 'trip/sub', git: true }],
    ['a separate folder with parentCwd', { cwdRel: 'other', parent: true }],
  ] as const)
    onCaseExactTmp(`${what}: <lead folder>/BOARD.md, not the denied agent file, one audit line`, () => {
      const audits: Array<[string, unknown]> = []
      const w = start({ lead: true, marker: boss, kit: old(), audits, ...layout })
      const board = `${w.leadFolder}/BOARD.md`
      expect(existsSync(join(w.leadFolder, '.talos-threads'))).toBe(false)
      expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
      expect(w.prompt).toContain(`Keep ${board} current the same turn`)
      for (const cmd of hookCommands(w)) expect(cmd).toContain(`TALOS_APP_THREAD_BOARD='${board}'`)
      for (const tool of ['Edit', 'Write', 'Read']) {
        expect(denied(w.settings.permissions.deny, tool, board), `${tool} ${board}`).toBe(false)
        expect(denied(w.settings.permissions.deny, tool, `${w.agentDir}/CLAUDE.md`)).toBe(true)
      }
      expect(audits.filter(([e]) => e === 'worker_state_shared_fallback')).toHaveLength(1)
    })
})

describe('the carried fence is read with the real path-rule matcher, ~ and globs included', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  const sharedHome = (w: ReturnType<typeof start>) => join(w.leadFolder, '.talos-threads', 'trip.state.md')
  for (const [what, rules] of [
    ['a ~ rule', () => ['Edit(~/agent/**)', 'Read(~/agent/**)', 'Write(~/agent/**)']],
    ['a glob', (a: string) => [`Edit(/${a}/threads/*.md)`, `Read(/${a}/**/*.state.md)`]],
  ] as const)
    onCaseExactTmp(`${what} that names the agent state file moves the state to .talos-threads`, () => {
      const w = start({ lead: true, marker: boss, rawDeny: rules })
      expect(existsSync(sharedHome(w))).toBe(true)
      expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(false)
      expect(w.prompt).toContain(`Keep ${sharedHome(w)} current the same turn`)
    })
  onCaseExactTmp('a bare Edit denies .talos-threads too: the start is refused plainly', () => {
    expect(() => start({ lead: true, marker: boss, rawDeny: () => ['Edit'] })).toThrow(/\.talos-threads/)
  })
  onCaseExactTmp('a ~ rule on another folder does not move it', () => {
    const w = start({ lead: true, marker: boss, rawDeny: () => ['Edit(~/elsewhere/**)'] })
    expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(true)
    expect(existsSync(sharedHome(w))).toBe(false)
  })
})

describe('the first fence folder whose .talos-threads no carried deny names', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  onCaseExactTmp('a parent lead that protects the first folder: the next carried fence folder is used', () => {
    // the thread runs in <home>/other with a fence of its own; its parent lead <home>/trip protects <home>/other
    const w = start({
      lead: true,
      marker: boss,
      cwdRel: 'other',
      parent: true,
      threadFence: 'plain',
      leadProtectsThread: true,
    })
    const shared = join(w.leadFolder, '.talos-threads', 'trip.state.md')
    expect(existsSync(shared)).toBe(true)
    expect(existsSync(join(w.folder, '.talos-threads', 'trip.state.md'))).toBe(false)
    for (const tool of ['Edit', 'Write', 'Read']) expect(denied(w.settings.permissions.deny, tool, shared)).toBe(false)
  })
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

describe('a bare Write or Read deny is not a denial of the state file (only Edit governs a write)', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  for (const [what, rules] of [
    ['a bare Write', () => ['Write']],
    ['a bare Read', () => ['Read']],
    ['a Write(path) rule, which Claude Code never matches', (a: string) => [`Write(/${a}/**)`]],
  ] as const)
    onCaseExactTmp(`${what}: the thread starts with its state in the agent folder`, () => {
      const w = start({ lead: true, marker: boss, rawDeny: rules })
      expect(existsSync(join(w.agentDir, 'threads', 'trip.state.md'))).toBe(true)
      expect(existsSync(join(w.leadFolder, '.talos-threads'))).toBe(false)
    })
})

describe('an older kit hook: the borrowed BOARD.md is allowed, checked, and only for a real lead folder', () => {
  const boss = JSON.stringify({ thread: 'boss', protect: ['/x'] })
  const old = () => sealedRelease({ fresh: true, noCaps: true })
  for (const [what, layout] of [
    ['a subfolder of a git-root lead', { cwdRel: 'trip/sub', git: true }],
    ['a separate folder with parentCwd', { cwdRel: 'other', parent: true }],
  ] as const)
    onCaseExactTmp(`${what}: Edit and Write of <lead folder>/BOARD.md are ALLOWED, not only not denied`, () => {
      const w = start({ lead: true, marker: boss, kit: old(), ...layout })
      const board = `${w.leadFolder}/BOARD.md`
      for (const tool of ['Edit', 'Write'])
        expect(allowed(w.settings.permissions.allow ?? [], w.settings.permissions.deny, tool, board), tool).toBe(true)
      // the exact file only: a sibling is not allowed by it
      expect(
        allowed(w.settings.permissions.allow ?? [], w.settings.permissions.deny, 'Edit', `${w.leadFolder}/NOTES.md`),
      ).toBe(false)
    })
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
  onCaseExactTmp(
    'a folder with a hand-written agent deny and no lead marker is no lead: .talos-threads, an accurate audit line',
    () => {
      const audits: Array<[string, unknown]> = []
      const w = start({
        lead: true,
        marker: null,
        kit: old(),
        audits,
        rawDeny: (a) => [`Edit(/${a}/**)`, `Read(/${a}/**)`],
      })
      expect(w.prompt).not.toContain('BOARD.md')
      expect(existsSync(join(w.leadFolder, '.talos-threads', 'trip.state.md'))).toBe(true)
      expect(audits.filter(([e]) => e === 'worker_state_shared_fallback')).toEqual([])
      const line = audits.filter(([e]) => e === 'worker_state_hook_old')
      expect(line).toHaveLength(1)
      expect(JSON.stringify(line[0]?.[1])).not.toContain('BOARD')
    },
  )
})
