// scripts/fleet-state-push.sh and scripts/fleet-rollcall.sh: one status line per machine on refs/fleet/<machine>, and the table that
// reads them back. Every test uses a temp BARE repository as origin and a temp clone; the real origin is never touched.
// gate-reads: scripts/fleet-state-push.sh scripts/fleet-rollcall.sh scripts/check-no-personal.sh
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const push = join(here, 'fleet-state-push.sh')
const rollcall = join(here, 'fleet-rollcall.sh')
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && !k.startsWith('TALOS_')),
)
const temps: string[] = []
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)))
  temps.push(d)
  return d
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    env: cleanEnv,
    encoding: 'utf8',
  })

/** A bare origin and a clone of it holding one commit on main. */
function fixture() {
  const origin = tmp('fleet-origin-')
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  const clone = tmp('fleet-clone-')
  git(clone, 'init', '-q', '-b', 'main')
  git(clone, 'remote', 'add', 'origin', origin)
  writeFileSync(join(clone, 'README.md'), 'hello\n')
  git(clone, 'add', '-A')
  git(clone, 'commit', '-q', '-m', 'first')
  git(clone, 'push', '-q', 'origin', 'main')
  return { origin, clone }
}

function runScript(script: string, cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [script, ...args], { cwd, encoding: 'utf8', env: { ...cleanEnv, ...env } })
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout }
}
const doPush = (clone: string, args: string[], machine: string | null = 'work', env: Record<string, string> = {}) =>
  runScript(push, clone, args, { ...(machine ? { TALOS_MACHINE: machine } : {}), ...env })
const doRoll = (clone: string, args: string[] = [], env: Record<string, string> = {}) =>
  runScript(rollcall, clone, args, env)
const refs = (origin: string) => git(origin, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/fleet/')
const at = (secondsAgo: number) => String(Math.floor(Date.now() / 1000) - secondsAgo)

describe('fleet-state-push.sh', () => {
  it('publishes one line to refs/fleet/<machine> as a parentless commit holding one file, headline', () => {
    const { origin, clone } = fixture()
    const r = doPush(clone, ['building the thing'])
    expect(r.code, r.out).toBe(0)
    const sha = git(origin, 'rev-parse', 'refs/fleet/work').trim()
    expect(git(origin, 'ls-tree', '--name-only', sha).trim()).toBe('headline')
    expect(git(origin, 'show', `${sha}:headline`)).toBe('building the thing\n')
    expect(git(origin, 'rev-list', '--parents', '-n', '1', sha).trim()).toBe(sha)
  })

  it('refuses a line check-no-personal refuses and pushes nothing', () => {
    const { origin, clone } = fixture()
    const before = git(origin, 'for-each-ref')
    const r = doPush(clone, [`mail me at ${['jo.smith', '@', 'gmail.com'].join('')}`])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('check-no-personal')
    expect(git(origin, 'for-each-ref')).toBe(before)
  })
})

describe('fleet-rollcall.sh', () => {
  it('shows a pushed line with an age', () => {
    const { clone } = fixture()
    expect(
      doPush(clone, ['building the thing'], 'work', { GIT_COMMITTER_DATE: at(3 * 3600 + 12 * 60 + 30) }).code,
    ).toBe(0)
    const r = doRoll(clone)
    expect(r.code, r.out).toBe(0)
    expect(r.stdout).toMatch(/work \| building the thing \| 3h12m/)
  })
})

describe('fleet-state-push.sh, more', () => {
  it("refuses a line from a private doc's Appendix P that sits in the main checkout's private-docs list, from a worktree", () => {
    const { origin, clone } = fixture()
    const main = tmp('fleet-main-')
    git(main, 'init', '-q', '-b', 'main')
    mkdirSync(join(main, 'scripts'))
    for (const f of ['fleet-state-push.sh', 'check-no-personal.sh', 'denylist.generic.txt'])
      cpSync(join(here, f), join(main, 'scripts', f))
    git(main, 'add', '-A')
    git(main, 'commit', '-q', '-m', 'scripts')
    const line = 'zq-private-doc-line-for-the-test-91'
    const doc = join(tmp('fleet-doc-'), 'private.md')
    writeFileSync(doc, `# t\n\n## Appendix P\n\n- ${line}\n`)
    writeFileSync(join(main, 'scripts/private-docs.txt'), `${doc}\n`) // untracked, as in a real main checkout
    const wt = join(tmp('fleet-wt-'), 'wt')
    git(main, 'worktree', 'add', '-q', '-b', 'other', wt)
    expect(existsSync(join(wt, 'scripts/private-docs.txt'))).toBe(false)
    const script = join(wt, 'scripts/fleet-state-push.sh')
    const bad = runScript(script, clone, [`about ${line} here`], { TALOS_MACHINE: 'work' })
    expect(bad.code).not.toBe(0)
    expect(bad.out).toContain('check-no-personal')
    expect(refs(origin)).toBe('')
    expect(runScript(script, clone, ['about something else'], { TALOS_MACHINE: 'work' }).code).toBe(0)
  })
})
