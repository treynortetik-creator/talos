// The pre-push hook and the gate it hands over to (scripts/gate.sh), for real: a real `git push` to a bare origin through the real hook, gate and
// installer. What matters is that `pnpm install` turns it on for every worktree, and that a failing check really stops the push.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { systemPathWithout } from './ci-test-env'
import { bad, here, setup } from './pre-push-helpers.ts'

// What the gate was asked to run, in order: the stand-ins write one line per call.
const TYPECHECK = 'pnpm -s typecheck'
const LINT = 'biome check .'
const NOTICES = ['pnpm -s --filter @talos-app/web build', 'pnpm -s notices:check'] // the notices read the built web bundle
const RETRIES = 'pnpm exec vitest run --project scripts scripts/ci-no-retries.test.ts'

describe.concurrent('pre-push hook', () => {
  it('`pnpm install` turns it on, and a failing check stops the push', async () => {
    const r = setup()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    expect((await r.push({})).code).toBe(0) // before the install: no hook
    expect(r.calls()).toEqual([])

    expect(r.install().status).toBe(0)
    r.change({ 'apps/web/src/b.ts': 'z\n' })
    const biome = await r.push({ FAIL: 'biome' })
    expect(biome.code).not.toBe(0)
    expect(biome.err).toContain('gate: REFUSED: lint failed')
    expect(r.ok(r.origin, 'rev-parse', 'feat')).not.toBe(r.ok(r.clone, 'rev-parse', 'HEAD')) // it did not get there

    const tsc = await r.push({ FAIL: 'pnpm' })
    expect(tsc.code).not.toBe(0)
    expect(tsc.err).toContain('gate: REFUSED: typecheck failed')
    const p = await r.push({})
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate: passed')
    expect(r.ok(r.origin, 'rev-parse', 'feat')).toBe(r.ok(r.clone, 'rev-parse', 'HEAD'))
  })

  it('a failing check or touched suite stops the push too', async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    r.stub(join(r.T, 'bin', 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; case "$*" in *ci-no-retries*) exit 1 ;; esac; exit 0')
    const check = await r.push()
    expect(check.code).not.toBe(0)
    expect(check.err).toContain('gate: REFUSED: retries failed')
    r.stub(join(r.T, 'bin', 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; case "$*" in *related*) exit 1 ;; esac; exit 0')
    const suite = await r.push()
    expect(suite.code).not.toBe(0)
    expect(suite.err).toContain('gate: REFUSED: tests (vitest related) failed')
  })

  it('a hit already on main is not blamed on this push, but the tree check still refuses it: main must be clean', async () => {
    const r = setup()
    r.install()
    r.ok(r.origin, 'update-ref', 'refs/heads/main', r.ok(r.clone, 'rev-parse', 'main'))
    r.change({ 'docs/old.md': `write to ${bad}\n` })
    r.ok(r.clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD') // pretend that commit already reached origin/main
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).not.toContain('the personal-data check failed on commit') // the range scan skips main's commits
    expect(p.err).toContain('gate: REFUSED: personal failed')
    expect(p.err).toContain('docs/old.md')
    expect(p.err).not.toContain(bad) // named by file and line, never printed
  })

  it('there is no warning-only mode: TALOS_PERSONAL_SCAN=warn still stops the push', async () => {
    const r = setup()
    r.install()
    r.change({ 'docs/a.md': `write to ${bad}\n` })
    const p = await r.push({ TALOS_PERSONAL_SCAN: 'warn' })
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('docs/a.md:1')
    expect(p.err).not.toContain('the push goes on')
    expect(p.err).not.toContain(bad)
  })

  it('a push is stopped for personal data even with no node_modules', async () => {
    const r = setup()
    r.install()
    rmSync(join(r.clone, 'node_modules'), { recursive: true })
    r.change({ 'docs/a.md': `write to ${bad}\n` })
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('check-no-personal: FAILED')
  })

  it('a missing check script stops the push; it is not read as a pass', async () => {
    const r = setup()
    r.install()
    r.change({}, ['scripts/check-no-personal.sh'])
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('check-no-personal.sh is missing')
  })

  it("a worktree runs the owner's private list from the main checkout, where the gitignored file lives", async () => {
    const secret = 'zq-private-marker-77'
    const r = setup()
    r.install()
    // The private list exists only in the main checkout, gitignored, like the real one.
    writeFileSync(join(r.clone, 'scripts/personal-denylist.txt'), `.*\t-\t${secret}\n`)
    r.ok(r.clone, 'checkout', '-q', 'main')
    const wt = join(r.T, 'wt2')
    r.ok(r.clone, 'worktree', 'add', '-q', '-b', 'other2', wt, 'HEAD')
    expect(existsSync(join(wt, 'scripts/personal-denylist.txt'))).toBe(false)
    r.stub(join(wt, 'node_modules/.bin/biome'), 'exit 0')
    mkdirSync(join(wt, 'docs'), { recursive: true })
    writeFileSync(join(wt, 'docs/n.md'), `notes ${secret}\n`)
    r.ok(wt, 'add', '-A')
    r.ok(wt, 'commit', '-qm', 'n')
    const p = await r.gitPush(wt, 'origin', 'HEAD:refs/heads/other2')
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('personal-denylist.txt rule line')
    expect(p.stderr).not.toContain(secret) // the hit is named by file and line, never printed
    // Without the list anywhere, the hook and the gate say only the generic rules ran, instead of implying more.
    rmSync(join(r.clone, 'scripts/personal-denylist.txt'))
    const q = await r.gitPush(wt, 'origin', 'HEAD:refs/heads/other2')
    expect(q.status, q.stderr).toBe(0)
    expect(q.stderr).toContain('only the generic personal-data rules ran')
    expect(q.stderr).toContain('gate: no private list')
  })

  it('without bun, or without node (a launchd job, a GUI git client), the push is refused: a gate that cannot run is not a pass', async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/bridge/test/x.test.ts': 'y\n' })
    const system = systemPathWithout(r.T, ['bun', 'node', 'pnpm'])
    const node = join(r.T, 'node-only')
    mkdirSync(node)
    symlinkSync(process.execPath, join(node, 'node'))
    r.stub(join(node, 'pnpm'), 'exit 0')
    const noBun = await r.push({ PATH: `${node}:${system}` })
    expect(noBun.code).not.toBe(0)
    expect(noBun.err).toContain('gate: REFUSED: no bun on PATH')
    const noNode = await r.push({ PATH: system })
    expect(noNode.code).not.toBe(0)
    expect(noNode.err).toContain('gate: REFUSED: no node on PATH')
  })

  it('a push it cannot place at all runs the full gate, it does not wave it through', async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    r.ok(r.clone, 'update-ref', '-d', 'refs/remotes/origin/main') // no origin/main to diff against
    expect((await r.push()).code).toBe(0)
    // no base to diff against: the timing lint (new and changed lines) says so and is skipped
    expect(r.calls()).toEqual([
      TYPECHECK,
      LINT,
      ...NOTICES,
      RETRIES,
      'pnpm exec vitest run',
      'bun run scripts/test-parallel.ts',
      'pnpm --version', // the green suite's record names the tools it ran with
    ])
  })

  it("files on disk that aren't what is being pushed refuse the push", async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'committed\n' })
    writeFileSync(join(r.clone, 'apps/web/src/b.ts'), 'edited, not committed\n')
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain("REFUSED: the files on disk aren't what you are pushing")
    expect(r.calls()).toEqual([])
  })

  it('with no node_modules it refuses: a gate that cannot run is not a pass', async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    rmSync(join(r.clone, 'node_modules'), { recursive: true })
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('gate: REFUSED: no node_modules here: run pnpm install')
  })
})

describe.concurrent('pre-push hook: a push of refs/heads/sdk alone gets the light gate', () => {
  const LIGHT_SAYS = 'pre-push: a push of refs/heads/sdk alone: the light gate'
  // a change that the full path would run the whole bridge suite for (the protocol), and the related Vitest files for
  const sdkSetup = () => {
    const r = setup()
    r.install()
    r.change({ 'packages/protocol/src/x.ts': 'y\n' })
    return r
  }

  it('sdk beside main takes the full path', async () => {
    const r = sdkSetup()
    const p = await r.push({}, 'HEAD:refs/heads/sdk', 'HEAD:refs/heads/main')
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain(LIGHT_SAYS)
    expect(r.calls()).toContain('bun run scripts/test-parallel.ts')
  })

  it('GATE_FULL=1 still asks for the full gate on an sdk push, and a failing check still stops the light one', async () => {
    const r = sdkSetup()
    const full = await r.push({ GATE_FULL: '1' }, 'HEAD:refs/heads/sdk')
    expect(full.code, full.err).toBe(0)
    expect(full.err).not.toContain(LIGHT_SAYS)
    expect(full.err).toContain('pre-push: the full gate (GATE_FULL=1)')
    expect(r.calls()).toContain('bun run scripts/test-parallel.ts')
    r.change({ 'packages/protocol/src/x.ts': 'z\n' })
    const red = await r.push({ FAIL: 'biome' }, 'HEAD:refs/heads/sdk')
    expect(red.code).not.toBe(0)
    expect(red.err).toContain('gate: REFUSED: lint failed')
  })

  it('a light run whose bridge tests fail refuses the push', async () => {
    const r = setup()
    r.install()
    r.change({ 'apps/bridge/test/x.test.ts': 'y\n' })
    const p = await r.push({ FAIL: 'bun' }, 'HEAD:refs/heads/sdk')
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('gate: REFUSED: tests (1 bridge files')
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/sdk').status).not.toBe(0) // it did not get there
  })
})

describe.concurrent('pre-push hook: a plain `git push` gates with the fast gate, as gate.sh --push does', () => {
  /** setup() with the fast gate's files on main already (a change to them is itself a gate input), the hook installed, and
   * a bun stand-in that also writes down the list of bridge test files it was handed. */
  const fastSetup = () => {
    const r = setup()
    r.change({
      'scripts/gate-fast.sh': readFileSync(join(here, 'gate-fast.sh'), 'utf8'),
      'scripts/gate-fast-keepout.txt': readFileSync(join(here, 'gate-fast-keepout.txt'), 'utf8'),
      'scripts/gate-inputs.txt': readFileSync(join(here, 'gate-inputs.txt'), 'utf8'),
      'docs/protected-paths.txt': 'apps/bridge/src/keys.ts\n',
      'apps/bridge/src/x.ts': 'export const x = 1\n',
      'apps/bridge/test/x.test.ts': "import { x } from '../src/x.ts'\n",
    })
    r.ok(r.clone, 'push', '-q', 'origin', 'HEAD:main') // before the install: no hook
    r.install()
    r.stub(
      join(r.T, 'bin', 'bun'),
      'case "$1" in --version) echo 1.4.4; exit 0 ;; -e) echo 3.45.0; exit 0 ;; esac; echo "bun $*" >> "$CALLS"; for a in "$@"; do [ -f "$a" ] && cat "$a" >> "$CALLS"; done; exit 0',
    )
    return r
  }

  it('the same fallback rules as gate.sh --fast: a gate input, or a keep-out path, runs the full gate and says why', async () => {
    for (const [file, why] of [
      ['scripts/new-tool.sh', 'scripts/new-tool.sh is a gate input'],
      ['packages/protocol/src/x.ts', 'packages/protocol/src/x.ts is on the keep-out list'],
    ]) {
      const r = fastSetup()
      r.change({ [file]: 'y\n' })
      const p = await r.push()
      expect(p.code, p.err).toBe(0)
      expect(p.err).toContain(`gate: full gate, not the fast one: ${why}`)
      expect(p.err).not.toContain('gate: fast gate:')
    }
  })

  it('a new branch is measured from its merge base with origin/main: every commit on it counts', async () => {
    const r = fastSetup()
    r.change({ 'apps/bridge/src/x.ts': 'export const x = 4\n' })
    r.change({ 'docs/a.md': 'more\n' })
    const p = await r.push({}, 'HEAD:refs/heads/brand-new')
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate: fast gate:')
    expect(r.calls()).toContain('test/x.test.ts') // the first commit's file, two commits back
  })

  it('a hit in a commit of the push still stops a fast push', async () => {
    const r = fastSetup()
    r.change({ 'docs/a.md': `write to ${bad}\n` })
    const p = await r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('docs/a.md:1')
  })
})
