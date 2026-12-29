import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO, run, type Sandbox, sandbox, treeHash } from './root-install-harness.ts'

const KIT = join(REPO, 'kit')
/** The file the installer keeps in the folder while a carry is under way (written first, removed last). */
const CARRY = '.talos-carry'
// The owner's own files: every one must be byte-for-byte the same after --apply.
const OWNER = [
  'CLAUDE.md',
  'memory/STATE.md',
  'memory/HANDOFF.md',
  'memory/2026-08-30.md',
  'wiki/me.md',
  'wiki/_index.md',
  'wiki/concepts/alpha.md',
  '.learnings/LEARNINGS.md',
  '.env',
]
const APPLY = ['--apply', '--yes']
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
const sums = (dir: string) => Object.fromEntries(OWNER.map((f) => [f, sha(join(dir, f))]))
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const settings = (dir: string) => join(dir, '.claude', 'settings.json')
const backups = (sb: Sandbox) => readdirSync(sb.home).filter((n) => n.includes('backup'))
type Hooks = { hooks?: Record<string, { hooks: { command: string }[] }[]> }
const hookCommands = (s: Hooks) =>
  Object.entries(s.hooks ?? {}).flatMap(([ev, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => `${ev} ${h.command}`)),
  )

function v1Agent(sb: Sandbox): string {
  const dir = join(sb.home, 'my-agent')
  const r = spawnSync('bash', [join(REPO, 'scripts', 'v1-agent-fixture.sh'), KIT, dir], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null', PYTHONDONTWRITEBYTECODE: '1' },
  })
  expect(r.status, r.stderr).toBe(0)
  return dir
}
const rollback = (sb: Sandbox, dir: string, backup: string) =>
  spawnSync('bash', [join(KIT, 'scripts', 'upgrade.sh'), '--rollback', backup, '--into', dir], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null' },
  })

// another clone, in the sandbox (a path under /home can stall on macOS, where /home is an automount)
const elsewhere = (sb: Sandbox) => join(sb.root, 'other-clone', 'apps', 'bridge')
const OWN_SERVER = { command: 'my-server', args: [] }
const serverOfAnotherClone = (sb: Sandbox, dir: string) =>
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'my-own-server': OWN_SERVER,
        'talos-app': { command: 'bun', args: ['run', '--cwd', elsewhere(sb), '--silent', 'start'] },
      },
    }),
  )

const apply = (sb: Sandbox, dir: string, gate = 'true') =>
  run(sb, ['--agent-dir', dir, '--no-app', ...APPLY], { TALOS_INSTALL_GATE_CMD: gate })

it(
  'refuses a kit file linked outside the agent before writing anything',
  () => {
    const sb = sandbox()
    const dir = v1Agent(sb)
    const hook = join(dir, 'hooks', 'session-start.py')
    const outside = join(sb.root, 'outside')
    renameSync(hook, outside)
    symlinkSync(outside, hook)
    const before = [treeHash(dir), sha(outside)]
    const r = apply(sb, dir)
    expect(r.code, r.out).toBe(1)
    expect([treeHash(dir), sha(outside)]).toEqual(before)
    expect(backups(sb)).toEqual([])
  },
  scaled(120_000),
)

it(
  'resumes a failed 1.x upgrade without losing permissions or servers and can roll it back',
  () => {
    const sb = sandbox()
    const dir = v1Agent(sb)
    serverOfAnotherClone(sb, dir)
    const was = {
      owner: sums(dir),
      settings: readFileSync(settings(dir), 'utf8'),
      mcp: readFileSync(join(dir, '.mcp.json'), 'utf8'),
    }

    const failed = apply(sb, dir, 'exit 1')
    expect(failed.code, failed.out).toBe(1)
    expect(existsSync(join(dir, CARRY))).toBe(true)
    expect(readFileSync(settings(dir), 'utf8')).toBe(was.settings)
    expect(readFileSync(join(dir, '.mcp.json'), 'utf8')).toBe(was.mcp)

    const ok = apply(sb, dir)
    expect(ok.code, ok.out).toBe(0)
    expect(existsSync(join(dir, CARRY))).toBe(false)
    expect(sums(dir)).toEqual(was.owner)
    expect(sha(join(dir, 'hooks', 'session-start.py'))).toBe(sha(join(KIT, 'hooks', 'session-start.py')))
    expect(existsSync(join(dir, 'hooks', 'pre-tool-guard.py'))).toBe(true)
    expect(backups(sb)).toHaveLength(1)
    const now = json(settings(dir))
    expect(now.permissions).toEqual(JSON.parse(was.settings).permissions)
    expect(hookCommands(now)).toEqual(expect.arrayContaining(hookCommands(JSON.parse(was.settings))))
    expect(hookCommands(now).some((h) => h.startsWith('PreToolUse') && h.includes('pre-tool-guard.py'))).toBe(true)
    const bridge = join(REPO, 'apps', 'bridge')
    const servers = json(join(dir, '.mcp.json')).mcpServers
    expect(servers['my-own-server']).toEqual(OWN_SERVER)
    expect(servers['talos-app'].args).toEqual([
      '--no-env-file',
      `--config=${join(bridge, 'bunfig.toml')}`,
      join(bridge, 'src', 'server.ts'),
    ])
    const back = rollback(sb, dir, join(sb.home, backups(sb)[0] as string))
    expect(back.status, back.stdout + back.stderr).toBe(0)
    expect(readFileSync(join(dir, '.mcp.json'), 'utf8')).toBe(was.mcp)
    expect(readFileSync(settings(dir), 'utf8')).toBe(was.settings)
    expect(readFileSync(join(dir, 'hooks', 'session-start.py'), 'utf8')).toContain('stale hook from kit 1.x')
    expect(existsSync(join(dir, '.talos-version'))).toBe(false)
    expect(sums(dir)).toEqual(was.owner)
  },
  scaled(300_000),
)
