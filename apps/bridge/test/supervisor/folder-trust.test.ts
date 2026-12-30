// Folder trust answered by the owner's own choice of folder (folder-trust.ts): what it writes, what it refuses, a concurrent writer,
// and the planner's use of it. Temp folders only; the config file is a stand-in for Claude Code's `.claude.json`.
import { afterAll, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeConfigFile } from '../../src/claude-dir.ts'
import { preAcceptFolderTrust } from '../../src/supervisor/folder-trust.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { testTempDir } from '../temp-dirs.ts'

import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

afterAll(cleanupReleases)

/** A home with the agent folder, the Talos home, a thread folder, and a Claude Code config holding other keys. */
function world() {
  const root = realpathSync(testTempDir('talos-bridge-test-trust-'))
  const home = join(root, 'home')
  const agentDir = join(home, 'agent')
  const talosHome = join(home, '.talos')
  const trip = join(home, 'work', 'trip')
  for (const d of [agentDir, talosHome, trip, join(home, '.claude')]) mkdirSync(d, { recursive: true })
  const configFile = claudeConfigFile(home)
  const original = {
    numStartups: 7,
    userID: 'not-a-real-id',
    projects: {
      [agentDir]: { hasTrustDialogAccepted: true, allowedTools: ['Read'], lastCost: 1.5 },
      [join(home, 'other')]: { hasTrustDialogAccepted: false, mcpServers: { a: { command: 'x' } } },
    },
    tipsHistory: { one: 3 },
  }
  writeFileSync(configFile, `${JSON.stringify(original, null, 2)}\n`, { mode: 0o600 })
  const input = (o: Partial<Parameters<typeof preAcceptFolderTrust>[0]> = {}) => ({
    configFile,
    folder: trip,
    chosen: [trip],
    home,
    talosHome,
    agentDir,
    ...o,
  })
  type Cfg = { projects: Record<string, unknown>; [k: string]: unknown }
  const read = () => JSON.parse(readFileSync(configFile, 'utf8')) as Cfg
  return {
    root,
    home,
    agentDir,
    talosHome,
    trip,
    configFile,
    original,
    input,
    read,
    bytes: () => readFileSync(configFile, 'utf8'),
  }
}

describe('what a pre-accept writes', () => {
  it('exactly the thread folder’s own key; every other key is what it was; the mode and the file’s newline stay', () => {
    const w = world()
    chmodSync(w.configFile, 0o640)
    expect(preAcceptFolderTrust(w.input())).toEqual({ ok: true, wrote: true })
    const now = w.read()
    expect(now.projects[w.trip as keyof typeof now.projects]).toEqual({ hasTrustDialogAccepted: true })
    // the same file with that one project entry taken out is the original with it taken out
    const strip = (c: typeof now) => {
      const { [w.trip as keyof typeof c.projects]: _gone, ...rest } = c.projects
      return { ...c, projects: rest }
    }
    expect(strip(now)).toEqual(w.original)
    expect(Object.keys(now.projects).sort()).toEqual([...Object.keys(w.original.projects), w.trip].sort())
    expect(statSync(w.configFile).mode & 0o777).toBe(0o640)
    expect(w.bytes().endsWith('\n')).toBe(true)
    // no temp file left beside it
    expect(readdirSync(w.home).filter((n) => n.startsWith('.claude.json.tmp.'))).toEqual([])
  })
})

describe('what it refuses, with the config left as it was', () => {
  const refused = (w: ReturnType<typeof world>, o: Parameters<typeof w.input>[0], why: RegExp) => {
    const before = w.bytes()
    const r = preAcceptFolderTrust(w.input(o))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.why).toMatch(why)
    expect(w.bytes()).toBe(before)
    expect(readdirSync(w.home).filter((n) => n.startsWith('.claude.json.tmp.'))).toEqual([])
  }
  it('$HOME, a folder holding $HOME, and / are refused even when the owner “chose” them', () => {
    const w = world()
    for (const f of [w.home, w.root, '/']) refused(w, { folder: f, chosen: [f] }, /inside the home folder/)
  })
  it('a folder that holds the agent folder or the Talos data, or sits in them or in ~/.claude', () => {
    const w = world()
    refused(w, { folder: w.agentDir, chosen: [w.agentDir] }, /agent folder/)
    refused(w, { folder: w.talosHome, chosen: [w.talosHome] }, /Talos data/)
    const inside = join(w.talosHome, 'workers')
    mkdirSync(inside, { recursive: true })
    refused(w, { folder: inside, chosen: [inside] }, /Talos data/)
    refused(w, { folder: join(w.home, '.claude'), chosen: [join(w.home, '.claude')] }, /~\/\.claude/)
  })
  it('a symlink to a parent: the folder named is a link, or the configured folder is a link into its own parent', () => {
    const w = world()
    // the session would launch in the real folder; the link as the folder is not its own real path
    const toHome = join(w.home, 'work', 'toHome')
    symlinkSync(w.home, toHome)
    refused(w, { folder: toHome, chosen: [toHome] }, /real path|inside the home/)
    // a configured "trip/up" that leads to its own parent "work": the real path is work, written under work
    const up = join(w.home, 'work', 'up')
    symlinkSync(join(w.home, 'work'), up)
    refused(w, { folder: join(w.home, 'work'), chosen: [up] }, /link into its own parent/)
    // a link to $HOME as the configured folder: refused as the home folder
    refused(w, { folder: w.home, chosen: [toHome] }, /inside the home folder/)
  })
  it('a folder the owner did not choose for a thread (a path outside the chosen set, a lookalike, a relative path)', () => {
    const w = world()
    const elsewhere = join(w.home, 'elsewhere')
    mkdirSync(elsewhere)
    refused(w, { folder: elsewhere }, /not one the owner chose/)
    refused(w, { folder: w.trip, chosen: [] }, /not one the owner chose/)
    refused(w, { folder: w.trip, chosen: ['trip', `${w.trip}/..`] }, /not one the owner chose/)
    refused(w, { folder: `${w.trip}/.` }, /plain absolute path/)
    refused(w, { folder: 'work/trip' }, /plain absolute path/)
    refused(w, { folder: join(w.home, 'gone'), chosen: [join(w.home, 'gone')] }, /does not exist/)
  })
  it('a config that is missing, not JSON, or the wrong shape is left alone and said', () => {
    const w = world()
    const good = w.bytes()
    for (const [bad, why] of [
      ['{ not json', /not valid JSON/],
      ['[1,2]', /not a JSON object/],
      [JSON.stringify({ projects: [] }), /projects is not an object/],
      [JSON.stringify({ projects: { [w.trip]: 5 } }), /entry .* is not an object/],
    ] as const) {
      writeFileSync(w.configFile, bad)
      refused(w, {}, why)
    }
    rmSync(w.configFile)
    const r = preAcceptFolderTrust(w.input())
    expect(r).toMatchObject({ ok: false })
    expect(existsSync(w.configFile)).toBe(false) // never created from nothing
    writeFileSync(w.configFile, good)
  })
})

describe('a concurrent writer', () => {
  it('a change between the read and the rename is kept: the write starts over on what is there now', () => {
    const w = world()
    let hits = 0
    const r = preAcceptFolderTrust(w.input(), () => {
      if (hits++ > 0) return
      // Claude Code rewrites its own file: a new top-level key and a changed project entry land after our read
      const cfg = w.read() as Record<string, unknown>
      cfg.numStartups = 8
      cfg.addedByClaude = { x: 1 }
      writeFileSync(w.configFile, `${JSON.stringify(cfg, null, 2)}\n`)
    })
    expect(r).toEqual({ ok: true, wrote: true })
    expect(hits).toBe(2)
    const now = w.read() as Record<string, unknown> & { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }
    expect(now.numStartups).toBe(8)
    expect(now.addedByClaude).toEqual({ x: 1 })
    expect(now.projects[w.trip]?.hasTrustDialogAccepted).toBe(true)
    expect(readdirSync(w.home).filter((n) => n.startsWith('.claude.json.tmp.'))).toEqual([])
  })
})

describe('Claude Code’s own lock (<config file>.lock, proper-lockfile: a folder made by mkdir)', () => {
  const lockOf = (w: ReturnType<typeof world>) => `${w.configFile}.lock`
  it('a lock that never lets go: not written, said, the config as it was, and the lock left exactly as it was (never stolen)', () => {
    const w = world()
    mkdirSync(lockOf(w))
    const old = new Date(Date.now() - 3_600_000) // even one that looks stale (Claude Code’s own rule is 10 s) is not ours to remove
    utimesSync(lockOf(w), old, old)
    const before = w.bytes()
    const waits: number[] = []
    const r = preAcceptFolderTrust(w.input(), undefined, (ms) => waits.push(ms))
    expect(r).toMatchObject({ ok: false, why: expect.stringContaining('its lock is held') })
    expect(w.bytes()).toBe(before)
    expect(existsSync(lockOf(w))).toBe(true)
    expect(statSync(lockOf(w)).mtimeMs).toBe(old.getTime())
  })
})

function planned(w: ReturnType<typeof world>) {
  const audit: Array<[string, Record<string, string> | undefined]> = []
  writeFileSync(join(w.agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
  const planner = workerPlanner({
    threadFolders: () => [],
    kitVendor: sealedRelease(),
    talosHome: w.talosHome,
    userHome: w.home,
    agentDir: w.agentDir,
    claudeDir: join(w.home, '.claude'),
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => ['--permission-mode=default'],
    managedDir: join(tmpdir(), 'talos-test-no-managed-settings'),
    audit: (e, f) => audit.push([e, f]),
  })
  const plan = () =>
    planner({
      thread: { id: 'trip', cwd: w.trip, model: 'inherit', effort: null, parentCwd: null },
      sessionId: '11111111-2222-3333-4444-555555555555',
      resume: false,
      nonce: 'ab'.repeat(16),
      baseEnv: { PATH: '/usr/bin', HOME: w.home, TALOS_APP_BRIDGE: '1' },
    })
  return { plan, audit }
}

it('a folder nobody recorded as the owner’s (lead init, a hand edit) is not pre-accepted: the card shows it', () => {
  const w = world()
  const saved = { ...PYTHON_RULES }
  const realProbe = fsProbe.stat
  try {
    Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 })
    // Make the planner see case-sensitive paths even on a Mac.
    fsProbe.stat = (p) => {
      const st = realProbe(p)
      return st ? { dev: st.dev, ino: [...p].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 1_000_003, 7) } : null
    }
    const { plan, audit } = planned(w)
    const before = w.bytes()
    expect('refused' in plan()).toBe(false)
    expect(w.bytes()).toBe(before)
    expect(audit.filter(([e]) => e === 'worker_folder_trust_refused')[0]?.[1]).toMatchObject({ thread: 'trip' })
    expect(audit.some(([e]) => e === 'worker_folder_trust_accepted')).toBe(false)
  } finally {
    fsProbe.stat = realProbe
    Object.assign(PYTHON_RULES, saved)
  }
})
