// What the supervisor hands the thread-session manager (P3d2, part 4): the dedicated threads from config.json, and each start's
// plan from worker-spec.ts. Temp folders; nothing is launched.

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mcpEntry } from '../../src/mcp-config.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import {
  dedicatedThreads,
  MAIN_ENV_UNKNOWN,
  mainCeiling,
  mainRead,
  mainSettingsRefusal,
  workerPlanner,
} from '../../src/supervisor/workers-wiring.ts'
import { grantToolRules, recordedWrite } from '../../src/tripwire.ts'
import type { WorkerThread } from '../../src/worker-lifecycle/worker-types.ts'
import { lockRecord } from '../lock-record.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

// The stand-in python3 files these tests build in temp folders are this user's own: the two trust rules (the system's folder
// first, nothing the session's user could change) are off here and back after each test; worker-hook.test.ts tests them.
const savedPythonRules = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))

// the sealed kit releases this file made: writable again and removed (kit-release-fixture.ts)
afterAll(cleanupReleases)
// the lock check below starts from the record of Talos's own bridge: with none (the clone sits in a temp folder) it skips
const { record: bridgeRecord, reason: noRecord } = lockRecord()
if (noRecord) console.warn(`skipping the lock re-check tests: ${noRecord}`)

/** No managed settings: the ceiling never reads the machine's own (managedDir is required in production code). */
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
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-wiring-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const config = (threads: unknown[], enabled = true) => ({
  default_thread: 'general',
  dedicated: { enabled },
  threads: [{ id: 'general', kind: 'fixed' }, { id: 'inbox', kind: 'system' }, ...threads],
})

describe('the dedicated threads', () => {
  it('only enabled, unarchived threads start and bad options grant no tools', () => {
    const trip = {
      id: 'trip',
      name: 'Trip',
      kind: 'user',
      session: 'dedicated',
      session_opts: { cwd: '/nohome/alex/trip', model: 'sonnet' },
    }
    expect(dedicatedThreads(config([trip]), '/a')?.[0]).toMatchObject({ id: 'trip', cwd: '/nohome/alex/trip' })
    expect(dedicatedThreads(config([trip], false), '/a')).toEqual([])
    expect(dedicatedThreads(config([{ ...trip, archived: true }]), '/a')).toEqual([])
    // session options that are there but cannot be read: the empty MCP list, and marked so their defaults restart nothing
    expect(dedicatedThreads(config([{ ...trip, session_opts: 'x' }]), '/a')?.[0]).toMatchObject({
      cwd: '/a',
      mcpAllow: [],
      optsUnread: ['session_opts'],
    })
  })
})

describe('the developer thread fence (owner ruling 2026-11-15)', () => {
  it('with the fence off, editing skills needs approval and editing settings stays forbidden', () => {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const trip = join(userHome, 'trip')
    for (const d of [agentDir, talosHome, trip, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
    const planner = workerPlanner({
      threadFolders: () => [],
      kitVendor: sealedRelease(),
      talosHome,
      userHome,
      agentDir,
      claudeDir: join(userHome, '.claude'),
      resolveClaude: () => '/usr/bin/claude',
      mainArgs: () => ['--permission-mode=default'],
      managedDir: NO_MANAGED,
      threadFence: () => false,
    })
    const p = planner({
      thread: { id: 'trip', cwd: trip, model: 'inherit', effort: null, parentCwd: null },
      sessionId: '11111111-2222-3333-4444-555555555555',
      resume: false,
      nonce: 'ab'.repeat(16),
      baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
    })
    if ('refused' in p) throw new Error(p.refused.detail)
    const { ask, deny } = JSON.parse(p.settingsJSON).permissions
    const c = `/${join(userHome, '.claude')}`
    expect(ask).toContain(`Edit(${c}/skills/**)`)
    expect(deny).not.toContain(`Edit(${c}/skills/**)`)
    expect(deny).toContain(`Edit(${c}/settings.json)`)
    expect(deny).toContain(`Edit(${c}/hooks/**)`)
  })
})

describe('a start’s plan', () => {
  function world() {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const trip = join(userHome, 'trip')
    for (const d of [agentDir, talosHome, trip, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
    const planner = workerPlanner({
      threadFolders: () => [],
      kitVendor: sealedRelease(),
      talosHome,
      userHome,
      agentDir,
      claudeDir: join(userHome, '.claude'),
      resolveClaude: () => '/usr/bin/claude',
      mainArgs: () => ['--permission-mode=default'],
      managedDir: NO_MANAGED,
    })
    const plan = (cwd: string, model = 'inherit') =>
      planner({
        thread: { id: 'trip', cwd, model, effort: null, parentCwd: null },
        sessionId: '11111111-2222-3333-4444-555555555555',
        resume: false,
        nonce: 'ab'.repeat(16),
        baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
      })
    const planSub = (thread: WorkerThread) =>
      planner({
        thread,
        sessionId: '11111111-2222-3333-4444-555555555555',
        resume: false,
        nonce: 'ab'.repeat(16),
        baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
      })
    return { root, userHome, agentDir, talosHome, trip, plan, planSub, planner }
  }
  const subOf = (cwd: string, parentCwd: string): WorkerThread => ({
    id: 'trip',
    cwd,
    model: 'inherit',
    effort: null,
    parentCwd,
    sub: { parentId: 'work', ownCwd: true, refusal: null, unreadable: {} },
  })
  it('a sub-thread at its parent’s own folder, outside it, through a link out, or under a fenced parent: refused, nothing made', () => {
    const w = world()
    expect(w.planSub(subOf(w.trip, w.trip))).toMatchObject({ refused: { code: 'start_failed' } })
    expect(w.planSub(subOf(`${w.trip}/`, w.trip))).toMatchObject({ refused: { code: 'start_failed' } })
    const outside = join(w.root, 'outside')
    mkdirSync(outside)
    expect(w.planSub(subOf(join(outside, 'x'), w.trip))).toMatchObject({ refused: { code: 'start_failed' } })
    symlinkSync(outside, join(w.trip, 'escape'))
    expect(w.planSub(subOf(join(w.trip, 'escape', 'made'), w.trip))).toMatchObject({
      refused: { code: 'start_failed' },
    })
    expect(existsSync(join(outside, 'x')) || existsSync(join(outside, 'made'))).toBe(false)
    // the parent's folder is the home itself: nothing is made in it
    const r = w.planSub(subOf(join(w.userHome, 'new'), w.userHome))
    expect(r).toMatchObject({ refused: { code: 'start_failed' } })
    expect('refused' in r && r.refused.detail).toContain("the parent's folder")
    expect(existsSync(join(w.userHome, 'new'))).toBe(false)
  })
  it('a start with no MCP list removes an mcp.json an earlier launch wrote (it holds server credentials)', () => {
    const w = world()
    const stale = join(w.talosHome, 'workers', 'trip', 'mcp', 'mcp.json')
    mkdirSync(join(w.talosHome, 'workers', 'trip', 'mcp'), { recursive: true })
    writeFileSync(stale, '{"mcpServers":{"x":{"env":{"TOKEN":"fake-secret"}}}}')
    const p = w.plan(w.trip)
    expect('refused' in p).toBe(false)
    expect(existsSync(stale)).toBe(false)
  })
})

describe('folder settings at launch', () => {
  function world(
    o: {
      permissionHook?: string
      kitVendor?: string
      path?: string
      root?: string
      threadFolders?: () => string[] | null
      mainArgs?: string[]
      /** The thread's folder, under the test's home (default: the agent folder). */
      cwd?: string
    } = {},
  ) {
    const root = o.root ?? tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    for (const d of [agentDir, talosHome, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
    if (o.cwd) mkdirSync(join(userHome, o.cwd), { recursive: true })
    writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
    const audit: Array<[string, Record<string, string> | undefined]> = []
    const planner = workerPlanner({
      threadFolders: () => [],
      kitVendor: o.kitVendor ?? sealedRelease(),
      talosHome,
      userHome,
      agentDir,
      claudeDir: join(userHome, '.claude'),
      resolveClaude: () => '/usr/bin/claude',
      mainArgs: () => o.mainArgs ?? ['--permission-mode=default'],
      managedDir: NO_MANAGED,
      ...(o.permissionHook ? { permissionHook: o.permissionHook.replace('<agent>', agentDir) } : {}),
      ...(o.threadFolders ? { threadFolders: o.threadFolders } : {}),
      audit: (e, f) => audit.push([e, f]),
    })
    const plan = planner({
      thread: {
        id: 'trip',
        cwd: o.cwd ? join(userHome, o.cwd) : agentDir,
        model: 'inherit',
        effort: null,
        parentCwd: null,
      },
      sessionId: '11111111-2222-3333-4444-555555555555',
      resume: false,
      nonce: 'ab'.repeat(16),
      baseEnv: { PATH: o.path ?? '/usr/bin', HOME: userHome },
    })
    return { plan, audit, agentDir, talosHome, root, userHome }
  }
  it('a thread folder’s own deny and ask rules still hold (copied in, made absolute): it does not load its settings', () => {
    const root = tmp()
    const folder = join(root, 'home', 'proj')
    mkdirSync(join(folder, '.claude'), { recursive: true })
    writeFileSync(
      join(folder, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['Read(./secrets/**)', 'Bash(rm:*)'], ask: ['Bash(git push:*)'] } }),
    )
    const w = world({ root, cwd: 'proj' })
    if (!('launch' in w.plan)) throw new Error(JSON.stringify(w.plan))
    const perms = JSON.parse(w.plan.settingsJSON).permissions
    expect(perms.deny).toContain(`Read(/${folder}/secrets/**)`)
    expect(perms.deny).toContain('Bash(rm:*)')
    expect(perms.ask).toContain('Bash(git push:*)')
  })
  it('a malformed deny rule blocks startup', () => {
    const root = tmp()
    const folder = join(root, 'home', 'proj', '.claude')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'settings.json'), JSON.stringify({ permissions: { deny: 'Bash(rm:*)' } }))
    expect(world({ root, cwd: 'proj' }).plan).toHaveProperty('refused')
  })
})

describe('Main’s mode for the ceiling, with Main’s own --settings (never wider than Main runs)', () => {
  function home() {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const claudeDir = join(userHome, '.claude')
    for (const d of [agentDir, join(talosHome, 'guards'), claudeDir]) mkdirSync(d, { recursive: true })
    const put = (p: string, mode: unknown) => writeFileSync(p, JSON.stringify({ permissions: { defaultMode: mode } }))
    const audits: Array<[string, Record<string, string> | undefined]> = []
    const ceiling = (args: string[]) =>
      mainCeiling({
        talosHome,
        userHome,
        agentDir,
        claudeDir,
        resolveClaude: () => '/usr/bin/claude',
        mainArgs: () => args,
        managedDir: NO_MANAGED,
        threadFolders: () => [],
        audit: (e, f) => audits.push([e, f]),
      }).defaultMode
    return { root, agentDir, talosHome, claudeDir, put, ceiling, audits }
  }
  it('unreadable settings default to plan mode without recording their contents', () => {
    const h = home()
    h.put(join(h.claudeDir, 'settings.json'), 'acceptEdits')
    expect(h.ceiling(['--settings', join(h.root, 'missing.json')])).toBe('plan')
    expect(h.ceiling(['--settings', '{private-setting}'])).toBe('plan')
    expect(JSON.stringify(h.audits)).not.toContain('private-setting')
  })
})

describe('the ceiling under managed settings and --setting-sources (what Main really runs under)', () => {
  function home() {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const claudeDir = join(userHome, '.claude')
    const managedDir = join(root, 'managed')
    for (const d of [agentDir, join(agentDir, '.claude'), talosHome, claudeDir, join(managedDir, 'managed-settings.d')])
      mkdirSync(d, { recursive: true })
    const put = (p: string, permissions: unknown) => writeFileSync(p, JSON.stringify({ permissions }))
    const inputs = (args: string[]) => ({
      talosHome,
      userHome,
      agentDir,
      claudeDir,
      managedDir,
      threadFolders: () => [],
      resolveClaude: () => '/usr/bin/claude',
      mainArgs: () => args,
    })
    const ceiling = (args: string[] = [], env: Record<string, string> = {}) =>
      mainCeiling(inputs(args), mainRead(inputs(args), env))
    return { root, agentDir, claudeDir, managedDir, put, ceiling }
  }

  it('a managed mode outranks the user’s: a managed plan makes the ceiling plan, not the user’s acceptEdits', () => {
    const h = home()
    h.put(join(h.claudeDir, 'settings.json'), { defaultMode: 'acceptEdits' })
    h.put(join(h.managedDir, 'managed-settings.json'), { defaultMode: 'plan' })
    expect(h.ceiling().defaultMode).toBe('plan')
    // several managed documents: the narrowest of the modes they name
    h.put(join(h.managedDir, 'managed-settings.json'), { defaultMode: 'acceptEdits' })
    h.put(join(h.managedDir, 'managed-settings.d', '10-org.json'), { defaultMode: 'default' })
    expect(h.ceiling().defaultMode).toBe('default')
  })
  it('managed deny rules are in the ceiling, from the file and the drop-in folder', () => {
    const h = home()
    h.put(join(h.managedDir, 'managed-settings.json'), { deny: ['Bash(curl:*)', 'Edit(*)'] })
    h.put(join(h.managedDir, 'managed-settings.d', '20-x.json'), { deny: ['Read(//etc/secret)'] })
    writeFileSync(join(h.managedDir, 'managed-settings.d', 'notes.txt'), 'not settings')
    const deny = h.ceiling().denyRules
    expect(deny).toEqual(expect.arrayContaining(['Bash(curl:*)', 'Edit(*)', 'Read(//etc/secret)']))
  })
})

describe('a thread session never starts under a restricted Main (it could not be held to it)', () => {
  const inputs = (args: string[], mainEnv?: Record<string, string>) => ({
    kitVendor: sealedRelease(),
    talosHome: '/nohome/alex/.talos',
    userHome: '/nohome/alex',
    agentDir: '/nohome/alex/agent',
    claudeDir: '/nohome/alex/.claude',
    managedDir: NO_MANAGED,
    threadFolders: () => [],
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => args,
    ...(mainEnv ? { mainEnv: () => mainEnv } : {}),
  })
  it('restricted by its flag or by the environment it runs under: refused, and said', () => {
    expect(mainSettingsRefusal(inputs(['--restricted']), 'trip')).toMatchObject({
      code: 'start_failed',
      mainRestricted: expect.stringContaining('restricted mode'),
    })
    const i = inputs([])
    expect(mainSettingsRefusal(i, 'trip', mainRead(i, { CLAUDE_CODE_RESTRICTED: 'on' }))).toMatchObject({
      mainRestricted: expect.stringContaining('restricted mode'),
    })
    expect(mainSettingsRefusal(i, 'trip', mainRead(i, {}))).toBeNull()
  })
  it('an adopted Main whose environment cannot be known: nothing is guessed, no thread session starts', () => {
    const i = inputs([])
    expect(mainSettingsRefusal(i, 'trip', mainRead(i, MAIN_ENV_UNKNOWN))).toMatchObject({
      code: 'start_failed',
      mainRestricted: expect.stringContaining("can't read"),
    })
  })
})

// skip: with no record of Talos's bridge (the clone sits in a temp folder) there is nothing to build the entry from
describe.skipIf(!!noRecord)('the extra lock’s check runs again right before the session starts', () => {
  function plan(osSandbox: boolean | 'kept_on', storedRules: unknown[] = []) {
    const root = tmp()
    const userHome = join(root, 'home')
    const agentDir = join(userHome, 'agent')
    const talosHome = join(userHome, '.talos')
    const trip = join(userHome, 'trip')
    for (const d of [agentDir, talosHome, trip, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
    // the entry Talos writes (a locked start checks it, as the sandbox's folder check always has)
    const trusted = bridgeRecord as { bun: string; bridgeDir: string }
    writeFileSync(
      join(agentDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'talos-app': mcpEntry(trusted.bridgeDir, talosHome, agentDir, trusted.bun) } }),
    )
    writeFileSync(join(talosHome, 'devices.json'), '{}', { mode: 0o600 })
    if (storedRules.length > 0) {
      const file = join(talosHome, 'config.json')
      recordedWrite(file, 'config', () =>
        writeFileSync(file, JSON.stringify({ version: 1, always_allow_tools: storedRules })),
      )
      grantToolRules(talosHome, storedRules as { tool: string; content: string; scope: string }[])
    }
    const p = workerPlanner({
      threadFolders: () => [],
      kitVendor: sealedRelease(),
      talosHome,
      userHome,
      agentDir,
      claudeDir: join(userHome, '.claude'),
      resolveClaude: () => '/usr/bin/claude',
      mainArgs: () => ['--permission-mode=default'],
      managedDir: NO_MANAGED,
      osSandbox: () => osSandbox,
      writableRoots: [],
    })({
      thread: { id: 'trip', cwd: trip, model: 'inherit', effort: null, parentCwd: null },
      sessionId: '11111111-2222-3333-4444-555555555555',
      resume: false,
      nonce: 'ab'.repeat(16),
      baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
    })
    if ('refused' in p) throw new Error(p.refused.detail)
    return { launch: p.launch, talosHome, root, lockNote: p.lockNote, settingsJSON: p.settingsJSON }
  }
  it('a link made after the plan and before the start is refused; clear before it', () => {
    const { launch, talosHome, root } = plan(true)
    expect(launch.beforeStart).toBeDefined()
    expect(launch.beforeStart?.()).toBeNull()
    linkSync(join(talosHome, 'devices.json'), join(root, 'extra'))
    expect(launch.beforeStart?.()).toContain('has another name')
  })
  it('config.json unreadable with the lock on before: it stays on for the launch and the plan carries the owner’s line', () => {
    const p = plan('kept_on')
    expect(p.launch.beforeStart).toBeDefined()
    expect(p.lockNote).toBe("Talos couldn't read its settings, so the extra lock stays on")
    expect(plan(true).lockNote).toBeUndefined()
  })
})
