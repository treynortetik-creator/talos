// A lead (light or sandbox) cannot Edit threads/<id>.state.md: its fence denies Edit under the agent folder, and a deny beats an
// allow. The fence stays whole; the lead's continuity file is its own BOARD.md instead. The planner knows a lead by the marker
// `lead init` writes in its folder. Real planner, temp folders, the generated hook run for real.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { leadSettings } from '../../src/lead/settings.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'
import { names, rulePath, ruleTool } from './rule-matcher.ts'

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
function start(o: { lead: boolean; profile?: 'light' | 'sandbox' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-lead-state-')))
  dirs.push(root)
  const userHome = join(root, 'home')
  const agentDir = join(userHome, 'agent')
  const talosHome = join(userHome, '.talos')
  const folder = join(userHome, 'trip')
  for (const d of [agentDir, talosHome, folder, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
  if (o.lead) {
    const lead = leadSettings({
      agentDir,
      talosHome,
      home: userHome,
      claudeDir: join(userHome, '.claude'),
      folder,
      profile: o.profile ?? 'light',
    })
    mkdirSync(join(folder, '.claude'), { recursive: true })
    writeFileSync(join(folder, '.claude', 'settings.json'), JSON.stringify(lead))
    writeFileSync(join(folder, '.talos-lead'), JSON.stringify({ thread: 'trip', protect: [agentDir, talosHome] }))
    writeFileSync(join(folder, 'BOARD.md'), '# Board\n- ship the ferry plan\n')
  }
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
    thread: { id: 'trip', cwd: folder, model: 'inherit', effort: null, parentCwd: null, name: 'Trip' },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
  })
  if ('refused' in p) throw new Error(p.refused.detail)
  const settings = JSON.parse(readFileSync(join(talosHome, 'workers', 'trip', 'settings.json'), 'utf8')) as Settings
  const prompt = readFileSync(join(talosHome, 'workers', 'trip', 'system-prompt.md'), 'utf8')
  return { p, settings, prompt, agentDir, folder, talosHome, userHome, root }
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
