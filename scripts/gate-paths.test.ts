// Handoff commits must never replace gate inputs or run hooks on the landing Mac.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
vi.setConfig({ testTimeout: scaled(90_000), hookTimeout: scaled(90_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}, 60_000) // many temp trees: the default 10 s ran out under a busy gate
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
/** A global git config with core.quotePath set as given: every git the scripts run reads it. */
const quoteConfig = (on: boolean) => {
  const f = join(tmp('qp-'), 'gitconfig')
  // no background repack after a commit: it deletes loose objects while a fixture's `git clone` copies them
  writeFileSync(f, `[core]\n\tquotePath = ${on}\n[maintenance]\n\tauto = false\n`)
  return f
}
const put = (root: string, f: string, t = 'x\n') => {
  mkdirSync(dirname(join(root, f)), { recursive: true })
  writeFileSync(join(root, f), t)
}

// gate-push.sh and the hook, from a clone with a bare origin and another machine (a cut-down gate-push.*.test.ts setup)
function pushSetup(quote: boolean) {
  const T = tmp('gp-paths-')
  const clone = join(T, 'clone')
  const other = join(T, 'other')
  const list = join(T, 'private-list.txt')
  writeFileSync(list, '# none\n')
  const env = gateTestEnv({
    TALOS_MACHINE: 'cyclops',
    TALOS_CI_CACHE: join(T, 'cache'),
    GIT_CONFIG_GLOBAL: quoteConfig(quote),
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  })
  const ok = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', a, { cwd, env, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const scripts = (dir: string) => {
    for (const f of [
      'pre-push.sh',
      'gate.sh',
      'gate-push.sh',
      'talos-machine.sh',
      'path-fold.sh',
      'install-hooks.sh',
      'check-no-personal.sh',
      'denylist.generic.txt',
      'gate-inputs.txt',
      'gate-wide-inputs.txt',
      'ci-desktop-gate.sh', // gate.sh and swift-race.sh ask it which paths need the Mac app's tests
    ]) {
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(dir, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(dir, 'scripts/gate'), { recursive: true })
    cpSync(join(repoRoot, '.githooks'), join(dir, '.githooks'), { recursive: true })
  }
  mkdirSync(clone)
  ok(clone, 'init', '-q', '-b', 'main')
  scripts(clone)
  put(clone, 'apps/web/src/a.ts')
  put(clone, 'docs/a.md')
  put(clone, '.gitignore', 'node_modules\n')
  ok(clone, 'add', '-A')
  ok(clone, 'commit', '-qm', 'base')
  const origin = join(T, 'origin.git')
  ok(T, 'clone', '-q', '--bare', clone, origin)
  ok(clone, 'remote', 'add', 'origin', origin)
  ok(clone, 'fetch', '-q', 'origin')
  ok(clone, 'branch', '-q', '--set-upstream-to=origin/main', 'main')
  ok(T, 'clone', '-q', origin, other)
  return { T, clone, other, list, env, ok, scripts }
}

// ---- the one list (scripts/gate-inputs.txt), matched as a Mac's disk matches names (scripts/path-fold.sh) -------------------
// A handoff is landed by another machine's gate, so a handoff that changes anything that gate sources, runs or reads its verdict
// from is refused: by the hook when pushed, by gate.sh --push --from when landed. APFS takes "Scripts/x.sh", a Kelvin-sign
// "pac<U+212A>age.json" and a long-s "<U+017F>cripts/" for scripts/x.sh, package.json and scripts/: on the landing Mac, checking out
// such a NEW name writes over the gate's own file. Names are put into commits with git's plumbing (no disk folding on the way in).
const KELVIN = 'K'
const LONG_S = 'ſ'
/** A commit of `files` on top of `parent` in `dir`, by plumbing: the names go in exactly as given, whatever the disk folds. */
function plumb(
  r: ReturnType<typeof pushSetup>,
  dir: string,
  parent: string,
  files: Record<string, string>,
  msg = 'plumbed',
) {
  const index = join(tmp('idx-'), 'index')
  const env = { ...r.env, GIT_INDEX_FILE: index }
  const g = (a: string[], input?: string) => {
    const p = spawnSync('git', ['-c', 'core.precomposeUnicode=false', ...a], { cwd: dir, env, encoding: 'utf8', input })
    if (p.status !== 0) throw new Error(`git ${a.join(' ')}: ${p.stderr}`)
    return p.stdout.trim()
  }
  g(['read-tree', parent])
  for (const [f, t] of Object.entries(files)) {
    const blob = g(['hash-object', '-w', '--stdin'], t)
    g(['update-index', '--add', '--cacheinfo', `100644,${blob},${f}`])
  }
  return g(['commit-tree', g(['write-tree']), '-p', parent, '-m', msg])
}
/** `files` as a handoff branch on origin, pushed past the hook (the landing machine's check is what is under test) */
const handoffOf = (r: ReturnType<typeof pushSetup>, files: Record<string, string>, msg?: string) => {
  const sha = plumb(r, r.clone, r.ok(r.clone, 'rev-parse', 'origin/main'), files, msg)
  r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', `${sha}:refs/heads/handoff/hestia/h`)
}
const land = (r: ReturnType<typeof pushSetup>) =>
  spawnSync('bash', ['scripts/gate.sh', '--push', '--from', 'origin/handoff/hestia/h'], {
    cwd: r.clone,
    env: { ...r.env, CHECK_EXTRA_RULES: r.list },
    encoding: 'utf8',
  })
/** `files` pushed as a handoff from the other machine, through its installed pre-push hook */
const hookPush = (r: ReturnType<typeof pushSetup>, files: Record<string, string>) => {
  r.scripts(r.other)
  spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: r.other, env: r.env, encoding: 'utf8' })
  const sha = plumb(r, r.other, r.ok(r.other, 'rev-parse', 'origin/main'), files)
  return spawnSync('git', ['push', '-q', 'origin', `${sha}:refs/heads/handoff/hestia/h`], {
    cwd: r.other,
    env: { ...r.env, CHECK_EXTRA_RULES: r.list },
    encoding: 'utf8',
  })
}
const LOOKALIKES = [`apps/new/pac${KELVIN}age.json`, `${LONG_S}cripts/gate.sh`]

describe('a handoff that changes a gate input (scripts/gate-inputs.txt, folded) is refused', () => {
  it('landing and the hook: Unicode lookalikes of package.json and scripts/', () => {
    for (const f of LOOKALIKES) {
      const r = pushSetup(true)
      handoffOf(r, { [f]: '{}\n' })
      const p = land(r)
      expect(p.status, `${f}: ${p.stderr}`).not.toBe(0)
      expect(p.stderr, f).toContain('changes the push path')
      const h = hookPush(pushSetup(true), { [f]: '{}\n' })
      expect(h.status, `${f}: ${h.stderr}`).not.toBe(0)
      expect(h.stderr, f).toContain('a handoff may not change the push path')
    }
  })
})

/** a commit with this exact tree and these parents, in `dir` */
const commitTree = (r: ReturnType<typeof pushSetup>, dir: string, tree: string, parents: string[], msg = 'plumbed') =>
  r.ok(dir, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', msg)
const treeOf = (r: ReturnType<typeof pushSetup>, dir: string, c: string) => r.ok(dir, 'rev-parse', `${c}^{tree}`)
/** the handoff branch on origin at `sha`, pushed past the hook */
const handoffAt = (r: ReturnType<typeof pushSetup>, sha: string) =>
  r.ok(r.clone, 'push', '-q', '--no-verify', 'origin', `${sha}:refs/heads/handoff/hestia/h`)
/** a handoff `build` makes on top of main in the other clone, pushed through its installed hook */
const hookPushBuilt = (r: ReturnType<typeof pushSetup>, build: (dir: string, base: string) => string) => {
  r.scripts(r.other)
  spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: r.other, env: r.env, encoding: 'utf8' })
  const sha = build(r.other, r.ok(r.other, 'rev-parse', 'origin/main'))
  return spawnSync('git', ['push', '-q', 'origin', `${sha}:refs/heads/handoff/hestia/h`], {
    cwd: r.other,
    env: { ...r.env, CHECK_EXTRA_RULES: r.list },
    encoding: 'utf8',
  })
}
const transient = (r: ReturnType<typeof pushSetup>, dir: string, base: string) => {
  const added = plumb(r, dir, base, { '.githooks/post-commit': '#!/bin/sh\necho hi\n', 'apps/web/src/t.ts': 'x\n' })
  const keep = plumb(r, dir, base, { 'apps/web/src/t.ts': 'x\n' })
  return commitTree(r, dir, treeOf(r, dir, keep), [added], 'drop the hook again')
}

describe('handoffs cannot change gate inputs or run hooks', () => {
  it('a gate input added and deleted again inside the handoff (net diff: nothing) is refused at landing and by the hook', () => {
    const r = pushSetup(true)
    handoffAt(r, transient(r, r.clone, r.ok(r.clone, 'rev-parse', 'origin/main')))
    const p = land(r)
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('changes the push path (.githooks/post-commit, a gate input')
    const h2 = pushSetup(true)
    const h = hookPushBuilt(h2, (dir, base) => transient(h2, dir, base))
    expect(h.status, h.stderr).not.toBe(0)
    expect(h.stderr).toContain('a handoff may not change the push path (.githooks/post-commit, a gate input')
  })

  it('landing runs no git hook: the checkout and the rebase run with hooks off', () => {
    const r = pushSetup(true)
    const marker = join(r.T, 'hook-ran')
    // main carries hooks that would write the marker, and the landing clone runs hooks from .githooks
    for (const h of ['post-checkout', 'post-rewrite', 'post-merge', 'pre-rebase']) {
      put(r.other, `.githooks/${h}`, `#!/bin/sh\necho ${h} >> '${marker}'\n`)
      chmodSync(join(r.other, `.githooks/${h}`), 0o755)
    }
    r.ok(r.other, 'add', '-A')
    r.ok(r.other, 'commit', '-qm', 'hooks')
    put(r.other, 'apps/web/src/m.ts', 'x\n') // one more main commit after them, so the handoff below needs a real rebase
    r.ok(r.other, 'add', '-A')
    r.ok(r.other, 'commit', '-qm', 'more')
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'pull', '-q')
    expect(existsSync(marker), 'a hook ran before the test (the pull)').toBe(false)
    r.ok(r.clone, 'config', 'core.hooksPath', '.githooks')
    // a control: with these hooks, a plain checkout in this clone does run one
    r.ok(r.clone, 'checkout', '-q', '--detach', 'HEAD')
    expect(existsSync(marker), 'the control hook did not run').toBe(true)
    rmSync(marker)
    r.ok(r.clone, 'checkout', '-q', 'main')
    rmSync(marker)
    // the handoff is based on the main before the last commit (hooks in its tree too), so the landing really rebases it
    const old = r.ok(r.clone, 'rev-parse', 'HEAD~1')
    handoffAt(r, plumb(r, r.clone, old, { 'apps/web/src/landed.ts': 'x\n' }))
    const p = land(r)
    expect(p.stderr).toContain('landing origin/handoff/hestia/h')
    expect(
      existsSync(marker),
      `a hook ran while landing: ${existsSync(marker) ? readFileSync(marker, 'utf8') : ''}`,
    ).toBe(false)
  })
})
