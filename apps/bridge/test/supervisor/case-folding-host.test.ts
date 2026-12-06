// The Mac's case-folding disk (APFS) and the thread-folder checks (case-folding.ts): an SDK plan the Mac host passed takes it, every other
// plan refuses it, and what keeps the protected files safe there (the guard hook, Seatbelt) is shown to hold.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { osSandboxSettings } from '../../src/guards/os-sandbox.ts'
import { buildGuardConfig, guardDecision } from '../../src/guards/rules.ts'
import { fsType, hostOs } from '../../src/supervisor/case-folding.ts'
import { caseFoldingRefused, foldsCase, fsProbe, workerFolderProblem } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

const onMac = process.platform === 'darwin'
const mac = test.skipIf(!onMac) // skip: these need a Mac's own case-folding disk and its real probe
const realProbe = fsProbe.stat
const realType = fsType.of
const dirs: string[] = []
afterEach(() => {
  hostOs.platform = process.platform
  fsProbe.stat = realProbe
  fsType.of = realType
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'cf-')))
  dirs.push(d)
  return d
}
const FOLDING = { dev: 1, ino: 1 } // every spelling is the same file, as on a case-folding disk
const folds = () => {
  fsProbe.stat = (p: string) => (p === '/' ? null : FOLDING)
}

describe('the thread folder on a case-folding file system: only an SDK plan the Mac host passed may take it', () => {
  mac(
    'the REAL probe: a normal folder passes workerFolderProblem for the Mac host’s SDK plan (it was refused on every stock Mac)',
    () => {
      const root = tmp()
      const folder = join(root, 'work')
      mkdirSync(folder)
      expect(foldsCase(folder), 'this Mac folds case').toBe(true)
      expect(workerFolderProblem(folder, root, join(root, 'talos'), true)).toBeNull()
    },
  )
  mac('the REAL probe: any other plan (a CLI one) is still refused the same folder', () => {
    const root = tmp()
    const folder = join(root, 'work')
    mkdirSync(folder)
    expect(workerFolderProblem(folder, root, join(root, 'talos'))).toContain('ignores letter case')
    expect(workerFolderProblem(folder, root, join(root, 'talos'), false)).toContain('ignores letter case')
  })
  test('Linux (or WSL) still refuses a case-folding folder, with the fake probe, even for a plan marked as the Mac host’s', () => {
    const root = tmp()
    const folder = join(root, 'Work')
    mkdirSync(folder)
    folds()
    hostOs.platform = 'linux'
    expect(caseFoldingRefused(folder)).toBe(true)
    expect(caseFoldingRefused(folder, true)).toBe(true)
    expect(workerFolderProblem(folder, root, join(root, 'talos'), true)).toContain('ignores letter case')
  })
  test('a darwin SDK plan takes it, with the fake probe too; a darwin CLI plan does not', () => {
    const root = tmp()
    const folder = join(root, 'Work')
    mkdirSync(folder)
    folds()
    hostOs.platform = 'darwin'
    fsType.of = () => 'apfs' // the volume type comes from `df -Y`, which only a Mac has
    expect(caseFoldingRefused(folder, true)).toBe(false)
    expect(caseFoldingRefused(folder, false)).toBe(true)
  })
})

const planFor = (extra: Record<string, unknown>) => {
  const root = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'cfp-')))
  dirs.push(root)
  const userHome = join(root, 'u')
  const agentDir = join(userHome, 'agent')
  const talosHome = join(userHome, '.talos')
  const proj = join(userHome, 'proj')
  for (const d of [agentDir, talosHome, proj, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(
    join(agentDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { 'talos-app': { command: 'bun', args: ['x'] } } }),
  )
  const planner = workerPlanner({
    threadFolders: () => [],
    kitVendor: sealedRelease(),
    talosHome,
    userHome,
    agentDir,
    resolvePython: () => '/usr/bin/python3',
    claudeDir: join(userHome, '.claude'),
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => ['--permission-mode=default'],
    managedDir: join(root, 'no-managed'),
  })
  return planner({
    thread: { id: 'trip', cwd: proj, model: 'inherit', effort: null, parentCwd: null },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin', HOME: userHome },
    ...extra,
  } as never)
}
const detail = (p: ReturnType<typeof planFor>) => ('refused' in p ? p.refused.detail : '')

// the whole planner on this Mac's real (case-folding) disk, as the supervisor runs it for both kinds of thread
describe('the planner while the Mac host runs: an SDK plan through the host passes, a CLI plan for the same folder is refused', () => {
  afterAll(cleanupReleases)
  mac('a CLI plan (no sdk, no macHost) is refused: the folder ignores letter case', () => {
    expect(detail(planFor({}))).toContain('ignores letter case')
  })
  mac('a CLI plan that claims macHost is still refused (the mark counts only with sdk)', () => {
    expect(detail(planFor({ macHost: true }))).toContain('ignores letter case')
  })
  mac('an SDK plan that the gate did not mark is refused', () => {
    expect(detail(planFor({ sdk: true }))).toContain('ignores letter case')
  })
  mac('an SDK plan the Mac host marked is planned: no refusal', () => {
    const p = planFor({ sdk: true, macHost: true })
    expect(detail(p)).toBe('')
    expect('launch' in p).toBe(true)
  })
})

// a case-folding disk of another kind (a stick, a share) is not the Mac's own: only APFS and HFS+ are taken
describe('the allowance is for APFS and HFS+ only', () => {
  const setup = () => {
    const root = tmp()
    const folder = join(root, 'Work')
    mkdirSync(folder)
    folds()
    hostOs.platform = 'darwin'
    return { root, folder }
  }
  for (const t of ['apfs', 'hfs'])
    test(`${t}: taken`, () => {
      const { root, folder } = setup()
      fsType.of = () => t
      expect(caseFoldingRefused(folder, true)).toBe(false)
      expect(workerFolderProblem(folder, root, join(root, 'talos'), true)).toBeNull()
    })
  for (const t of ['exfat', 'msdos', 'smbfs', 'ntfs', 'webdav', 'nfs', 'ufsd_NTFS'])
    test(`${t}: still refused for the Mac host's own SDK plan`, () => {
      const { root, folder } = setup()
      fsType.of = () => t
      expect(caseFoldingRefused(folder, true)).toBe(true)
      expect(workerFolderProblem(folder, root, join(root, 'talos'), true)).toContain('ignores letter case')
    })
  test('a type that cannot be read is refused (the safe side)', () => {
    const { folder } = setup()
    fsType.of = () => null
    expect(caseFoldingRefused(folder, true)).toBe(true)
  })
  mac('the real type of this Mac’s temp folder is read (apfs or hfs)', () => {
    expect(['apfs', 'hfs']).toContain(fsType.of(tmp()) as string)
  })
  mac('through the planner: a talos home on exFAT is refused even though the folder is on APFS', () => {
    fsType.of = (p) => (p.includes('/.talos') ? 'exfat' : 'apfs')
    expect(detail(planFor({ sdk: true, macHost: true }))).toContain('ignores letter case')
  })
})

describe('case variants of the denied paths stay denied on a real Mac disk', () => {
  const setup = () => {
    const root = tmp()
    const userHome = join(root, 'user')
    const home = join(userHome, '.config', 'talos')
    for (const d of ['sdk-host', 'sdk-host-requests', 'threads']) mkdirSync(join(home, d), { recursive: true })
    mkdirSync(join(root, 'claude'))
    mkdirSync(join(root, 'checkout', 'docs'), { recursive: true })
    const cfg = buildGuardConfig({ home, checkout: join(root, 'checkout'), claudeHome: join(root, 'claude'), userHome })
    return { root, home, cfg }
  }
  mac('the tool guard refuses SDK-HOST/seal-ok and SDK-Host-Requests/x in any spelling, as the plain one', () => {
    const { home, cfg } = setup()
    const files = [
      join(home, 'sdk-host', 'seal-ok'),
      join(home, 'SDK-HOST', 'seal-ok'),
      join(home, 'Sdk-Host', 'Seal-OK'),
      join(home, 'SDK-Host-Requests', 'x'),
      join(home, 'sdk-host-requests', 'X'),
      join(home.replace('/user/.config/talos', '/USER/.CONFIG/TALOS'), 'SDK-HOST', 'seal-ok'),
    ]
    for (const f of files)
      for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
        expect(guardDecision({ tool_name: tool, tool_input: { file_path: f } }, cfg), `${tool} ${f}`).toBeDefined()
    for (const c of [
      `echo ok > ${join(home, 'SDK-HOST', 'seal-ok')}`,
      `printf x > ${join(home, 'SDK-Host-Requests', 'x')}`,
    ])
      expect(guardDecision({ tool_name: 'Bash', tool_input: { command: c } }, cfg), c).toBeDefined()
  })
  const sandboxExec = '/usr/bin/sandbox-exec'
  // The block is what the bridge's twin of the Swift builder makes for the Mac (platform darwin; the Swift side is held to it by the
  // golden parity tests), written into a Seatbelt profile in the two rule forms Claude Code's sandbox runtime uses for a write deny: the
  // path and everything under it denied for any write, and a deny on creating or removing at the path. NOT the runtime's whole profile
  // (that is built inside the claude program and cannot be called from a test): its deny rules were checked by hand against the profile
  // the program's own code generates (SDK 0.3.299) with the same results, see the commit message of R1-2.
  // skip: Seatbelt (sandbox-exec) exists only on a Mac
  test.skipIf(!onMac || !existsSync(sandboxExec))(
    'Seatbelt, with a profile built from the bridge twin’s sandbox block: every case variant of a protected path is refused, a path that is not there yet included',
    () => {
      const root = tmp()
      const talosHome = join(root, 'TalosHome')
      const userHome = join(root, 'UserHome')
      const folder = join(root, 'Agent')
      for (const d of [talosHome, userHome, folder]) mkdirSync(d)
      const p = osSandboxSettings({
        talosHome,
        userHome,
        folder,
        platform: 'darwin',
        trusted: null,
        writableRoots: [],
      })
      const denyWrite = (p.sandbox.filesystem as { denyWrite: string[] }).denyWrite
      expect(denyWrite).toContain(join(talosHome, 'sdk-host'))
      expect(denyWrite).toContain(join(talosHome, 'sdk-host-requests'))
      const quote = (x: string) => JSON.stringify(x)
      const profile = join(root, 'p.sb')
      writeFileSync(
        profile,
        [
          '(version 1)',
          '(allow default)',
          `(deny file-write* ${denyWrite.map((d) => `(subpath ${quote(d)})`).join(' ')})`,
          `(deny file-write-unlink file-write-create ${denyWrite.map((d) => `(subpath ${quote(d)})`).join(' ')})`,
          '',
        ].join('\n'),
      )
      const write = (target: string) =>
        spawnSync(sandboxExec, ['-f', profile, '/bin/sh', '-c', `echo x > '${target}'`], { encoding: 'utf8' })
      mkdirSync(join(talosHome, 'sdk-host'))
      mkdirSync(join(talosHome, 'sdk-host-requests'))
      const t = talosHome
      const upper = t.replace('TalosHome', 'TALOSHOME')
      const lower = t.replace('TalosHome', 'taloshome')
      for (const target of [
        `${t}/sdk-host/seal-ok`, // the plain spelling, before its first write (it is not there yet)
        `${t}/SDK-HOST/seal-ok`,
        `${t}/Sdk-Host/SEAL-OK`,
        `${upper}/SDK-HOST/seal-ok`,
        `${lower}/sdk-host/seal-ok`,
        `${t}/SDK-Host-Requests/x`,
        `${upper}/sdk-host-requests/X`,
        `${lower}/Sdk-Host-Requests/x`,
      ]) {
        const r = write(target)
        expect(r.status, `${target}: ${r.stderr}`).not.toBe(0)
        expect(r.stderr).toContain('Operation not permitted')
      }
      expect(existsSync(join(talosHome, 'sdk-host', 'seal-ok'))).toBe(false)
      // the control: a folder the block does not protect is written, so the refusals above are the rules'
      expect(write(`${folder}/ok`).status).toBe(0)
    },
  )
})
