// Part of what was gate-push.test.ts (helpers: gate-push-helpers.ts).
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { here, repoRoot, setup, TYPECHECK } from './gate-push-helpers'

describe('handoff: a machine that cannot gate hands finished work to one that can', () => {
  /** The slow machine: a handoff branch pushed from `other` with the real hook installed there. */
  /** A private list on the handing machine: a handoff is refused without one. */
  const listed = (r: ReturnType<typeof setup>) => {
    const f = join(r.T, 'private-list.txt')
    writeFileSync(f, '# none\n')
    return { ...r.env, CHECK_EXTRA_RULES: f }
  }
  /** The landing machine's private list: --from refuses without one. */
  const landing = (r: ReturnType<typeof setup>) => ({ CHECK_EXTRA_RULES: listed(r).CHECK_EXTRA_RULES })
  const handOff = (
    r: ReturnType<typeof setup>,
    branch: string,
    files: Record<string, string>,
    o: { list?: boolean; author?: string } = {},
  ) => {
    for (const f of [
      'pre-push.sh',
      'check-no-personal.sh',
      'check-token-shapes.sh',
      'denylist.generic.txt',
      'install-hooks.sh',
      'gate.sh',
      'talos-machine.sh',
      'path-fold.sh',
    ]) {
      mkdirSync(join(r.other, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(r.other, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(r.other, 'scripts/gate'), { recursive: true })
    cpSync(join(repoRoot, '.githooks'), join(r.other, '.githooks'), { recursive: true })
    spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: r.other, env: r.env, encoding: 'utf8' })
    r.ok(r.other, 'pull', '-q')
    const env = { ...(o.list === false ? r.env : listed(r)), ...(o.author ? { GIT_AUTHOR_NAME: o.author } : {}) }
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(dirname(join(r.other, f)), { recursive: true })
      writeFileSync(join(r.other, f), t)
    }
    spawnSync('git', ['add', '-A'], { cwd: r.other, env })
    spawnSync('git', ['commit', '-qm', 'change'], { cwd: r.other, env })
    return spawnSync('git', ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], {
      cwd: r.other,
      env,
      encoding: 'utf8',
    })
  }

  it('a handoff branch takes the personal-data check only, not the gate', () => {
    const r = setup()
    rmSync(join(r.T, 'calls.log'), { force: true })
    const p = handOff(r, 'handoff/hestia/hooks', { 'apps/web/src/h.ts': 'from hestia\n' })
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('a handoff branch: the personal-data check passed')
    expect(r.calls()).toEqual([]) // no typecheck, no lint, no suites
  })

  it('personal data in a handoff is refused (the check is always on)', () => {
    const r = setup()
    const p = handOff(r, 'handoff/hestia/leak', { 'docs/n.md': `mail ${['jo.smith', '@', 'gmail.com'].join('')}\n` })
    expect(p.stderr).not.toContain('no private list for it')
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
  })

  it('only that namespace: another branch, or a handoff name of another shape, still gets the gate or is refused', () => {
    const r = setup()
    const other = handOff(r, 'feature/x', { 'apps/web/src/h.ts': 'x\n' })
    expect(other.stderr).not.toContain('a handoff branch')
    expect(other.stderr).toContain('gate: REFUSED: no node_modules here') // the gate ran, as for any branch
    expect(other.status).not.toBe(0)
    const bad = spawnSync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/handoff/hestia'], {
      cwd: r.other,
      env: listed(r),
      encoding: 'utf8',
    })
    expect(bad.status).not.toBe(0)
    expect(bad.stderr).toContain('a handoff branch is refs/heads/handoff/<machine>/<name>')
  })

  it('--from lands it: rebased onto main, the full gate, pushed by sha with its author, the branch deleted, back where it was', () => {
    const r = setup()
    const h = handOff(r, 'handoff/hestia/hooks', { 'apps/web/src/h.ts': 'from hestia\n' }, { author: 'Hestia' })
    expect(h.status, h.stderr).toBe(0)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1') // a commit lands on main meanwhile
    r.change(r.other, { 'docs/z.md': 'meanwhile\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    r.ok(r.clone, 'checkout', '-q', '-b', 'mine')
    const p = r.gatePush(landing(r), ['--from', 'origin/handoff/hestia/hooks'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('landing origin/handoff/hestia/hooks')
    expect(r.calls()).toContain(TYPECHECK)
    expect(r.ok(r.origin, 'log', '-2', '--format=%s', 'main').split('\n')).toEqual(['change', 'change'])
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/h.ts')).toBe('from hestia')
    expect(r.ok(r.origin, 'show', 'main:docs/z.md')).toBe('meanwhile')
    expect(r.ok(r.origin, 'log', '-1', '--format=%an', 'main')).toBe('Hestia') // its author, not the landing machine's
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/handoff/hestia/hooks').status).not.toBe(0) // deleted
    expect(r.ok(r.clone, 'symbolic-ref', '--short', 'HEAD')).toBe('mine') // back on its own branch
  })

  it('--from takes only a handoff branch: never main or another branch', () => {
    const r = setup()
    for (const from of ['origin/main', 'origin/feature/x', 'origin/handoff/hestia', 'upstream/handoff/a/b']) {
      const p = r.gatePush({}, ['--from', from])
      expect(p.code, from).toBe(1)
      expect(p.err).toContain('--from takes origin/handoff/<machine>/<name>')
    }
  })

  it('the landing machine must have the private list, or --from refuses', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/x', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const p = r.gatePush({ CHECK_EXTRA_RULES: '' }, ['--from', 'origin/handoff/hestia/x'])
    expect(p.code).toBe(1)
    expect(p.err).toContain('landing a handoff needs the private list')
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/handoff/hestia/x').status).toBe(0) // left for another
  })

  // ---- Delphi's personal-ok stamp: an annotated tag at refs/personal-ok/<tip>, peeled to <tip>, lets a machine with no
  // private list land a handoff, when the rebase keeps every patch-id.
  const NEEDS_LIST = 'landing a handoff needs the private list'
  const CHANGED = 'the rebase changed the stamped commits; a machine with the private list lands it'
  const ten = (n3 = 'three') => `one\ntwo\n${n3}\nfour\nfive\nsix\nseven\neight\nnine\nten\n`
  const tipOf = (r: ReturnType<typeof setup>, name: string) =>
    r.ok(r.origin, 'rev-parse', `refs/heads/handoff/hestia/${name}`)
  /** A stamp on the remote, made by hand in the bare origin: an annotated tag object at refs/personal-ok/<ref name>. */
  const stamp = (r: ReturnType<typeof setup>, named: string, peeled: string) => {
    r.ok(r.origin, 'tag', '-a', '-m', 'personal-ok', 'stamp-tmp', peeled)
    r.ok(r.origin, 'update-ref', `refs/personal-ok/${named}`, r.ok(r.origin, 'rev-parse', 'refs/tags/stamp-tmp'))
    r.ok(r.origin, 'tag', '-d', 'stamp-tmp')
  }
  /** main gets a file of ten lines, the handoff changes line 6 of it, and main then changes line 3 (inside line 6's context). */
  const shiftedContext = (r: ReturnType<typeof setup>, name: string) => {
    r.change(r.other, { 'apps/web/src/ctx.ts': ten() })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const h = handOff(r, `handoff/hestia/${name}`, { 'apps/web/src/ctx.ts': ten().replace('six', 'SIX') })
    expect(h.status, h.stderr).toBe(0)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1')
    r.change(r.other, { 'apps/web/src/ctx.ts': ten('THREE') })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
  }
  const landed = (r: ReturnType<typeof setup>, name: string) =>
    r.git(r.origin, 'rev-parse', '--verify', '-q', `refs/heads/handoff/hestia/${name}`).status !== 0

  it('a valid stamp (an annotated tag peeled to the exact tip) lets a machine with no private list land a handoff', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/ok', { 'apps/web/src/h.ts': 'from hestia\n' }).status).toBe(0)
    const tip = tipOf(r, 'ok')
    stamp(r, tip, tip)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1') // a commit lands on main meanwhile: a clean rebase
    r.change(r.other, { 'docs/z.md': 'meanwhile\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/ok'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain(NEEDS_LIST)
    expect(r.ok(r.origin, 'show', 'main:apps/web/src/h.ts')).toBe('from hestia')
    expect(r.ok(r.origin, 'show', 'main:docs/z.md')).toBe('meanwhile')
    expect(landed(r, 'ok')).toBe(true)
    // the stamp was fetched into a ref of this machine's own
    expect(r.ok(r.clone, 'rev-parse', `refs/personal-ok-remote/${tip}^{commit}`)).toBe(tip)
  })

  it('a stamp that is not for this tip is refused: named for it but peeled elsewhere, or for another sha', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/other', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'other')
    const base = r.ok(r.origin, 'rev-parse', 'main')
    stamp(r, tip, base) // the ref is named for the tip but its tag points at main
    const a = r.gatePush({}, ['--from', 'origin/handoff/hestia/other'])
    expect(a.code).toBe(1)
    expect(a.err).toContain(NEEDS_LIST)
    expect(a.err).toContain('not for this exact commit')
    r.ok(r.origin, 'update-ref', '-d', `refs/personal-ok/${tip}`)
    stamp(r, base, tip) // a stamp named for another sha, whose tag does peel to the tip
    const b = r.gatePush({}, ['--from', 'origin/handoff/hestia/other'])
    expect(b.code).toBe(1)
    expect(b.err).toContain(NEEDS_LIST)
    expect(landed(r, 'other')).toBe(false)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(base)
  })

  it('a lightweight tag, or a stamp ref that is a commit, is refused', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/light', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'light')
    r.ok(r.origin, 'update-ref', `refs/personal-ok/${tip}`, tip) // a ref straight at the commit: what a lightweight tag is
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/light'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(NEEDS_LIST)
    expect(p.err).toContain('not an annotated tag')
    expect(landed(r, 'light')).toBe(false)
  })

  it('no stamp at all still needs the private list, and a local ref of the stamp name is never trusted', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/none', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const tip = tipOf(r, 'none')
    // forged here by hand: a good annotated tag in this checkout's own stamp namespace, and nothing on the remote
    r.ok(r.clone, 'fetch', '-q', 'origin', 'refs/heads/handoff/hestia/none')
    r.ok(r.clone, 'tag', '-a', '-m', 'forged', 'forged-tmp', tip)
    r.ok(r.clone, 'update-ref', `refs/personal-ok-remote/${tip}`, r.ok(r.clone, 'rev-parse', 'refs/tags/forged-tmp'))
    r.ok(r.clone, 'update-ref', `refs/personal-ok/${tip}`, r.ok(r.clone, 'rev-parse', 'refs/tags/forged-tmp'))
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/none'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(NEEDS_LIST)
    expect(landed(r, 'none')).toBe(false)
  })

  it('a stamp whose rebase changes a commit patch-id (main changed a line inside its context) is refused', () => {
    const r = setup()
    shiftedContext(r, 'ctx')
    const tip = tipOf(r, 'ctx')
    stamp(r, tip, tip)
    const before = r.ok(r.origin, 'rev-parse', 'main')
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/ctx'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(CHANGED)
    expect(r.ok(r.origin, 'rev-parse', 'main')).toBe(before)
    expect(landed(r, 'ctx')).toBe(false)
    expect(r.calls()).not.toContain(TYPECHECK) // refused before any gate ran
  })

  it('a stamp whose rebase drops a commit that main already has is refused', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/dup', { 'apps/web/src/h.ts': 'same\n' }).status).toBe(0)
    const tip = tipOf(r, 'dup')
    stamp(r, tip, tip)
    r.ok(r.other, 'checkout', '-q', 'HEAD~1')
    // the same change as a DIFFERENT commit: its own message, so it can't collide with the handoff's commit (same tree,
    // parent, author and second would give the very same sha, and then the rebase drops nothing)
    writeFileSync(join(r.other, 'apps/web/src/h.ts'), 'same\n')
    r.ok(r.other, 'add', '-A')
    r.ok(r.other, 'commit', '-qm', 'the same change, another commit')
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    expect(r.ok(r.other, 'rev-parse', 'HEAD').trim()).not.toBe(tip)
    const p = r.gatePush({}, ['--from', 'origin/handoff/hestia/dup'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(CHANGED)
    expect(landed(r, 'dup')).toBe(false)
  })

  it('a stamp is checked again at the requeue rebase in the lease loop: main moves during the gate', () => {
    const r = setup()
    r.change(r.other, { 'apps/web/src/ctx.ts': ten() })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:main')
    expect(handOff(r, 'handoff/hestia/loop', { 'apps/web/src/ctx.ts': ten().replace('six', 'SIX') }).status).toBe(0)
    const tip = tipOf(r, 'loop')
    stamp(r, tip, tip)
    const shift = `cd '${r.other}' && git fetch -q && git checkout -q --detach origin/main && printf '%s' '${ten('THREE')}' > apps/web/src/ctx.ts && git add -A && git commit -qm shift && git push -q --no-verify origin HEAD:main`
    const p = r.gatePush({ ON_TYPECHECK: shift }, ['--from', 'origin/handoff/hestia/loop'])
    expect(p.code).toBe(1)
    expect(p.err).toContain(CHANGED)
    expect(landed(r, 'loop')).toBe(false)
  })

  it('a handoff may not change the push path, at the hook or at landing', () => {
    const r = setup()
    const p = handOff(r, 'handoff/hestia/gate', { 'scripts/gate.sh': '#!/bin/sh\nexit 0\n' })
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('a handoff may not change the push path')
    // pushed past the hook anyway: the landing machine refuses it too
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'HEAD:refs/heads/handoff/hestia/gate')
    const l = r.gatePush(landing(r), ['--from', 'origin/handoff/hestia/gate'])
    expect(l.code).toBe(1)
    expect(l.err).toContain('changes the push path')
  })

  it('the push-path guard holds on a large handoff and ignores case (no early-exit pipe, no Scripts/Gate.sh)', () => {
    const r = setup()
    // package.json: a file the hook does not itself run (an edited hook in the handing clone would run in its place)
    const many: Record<string, string> = { 'package.json': '{}\n' }
    for (let i = 0; i < 3000; i++) many[`apps/web/src/m/f${i}.ts`] = `${i}\n`
    const p = handOff(r, 'handoff/hestia/big', many)
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('a handoff may not change the push path')
    const q = handOff(r, 'handoff/hestia/case', { 'apps/web/Vitest.config.ts': 'export default {}\n' }) // nested, any case
    expect(q.status).not.toBe(0)
    expect(q.stderr).toContain('a handoff may not change the push path')
  })

  it('a commit added to the handoff while it lands is kept: the branch is deleted only if it holds what landed', () => {
    const r = setup()
    expect(handOff(r, 'handoff/hestia/more', { 'apps/web/src/h.ts': 'x\n' }).status).toBe(0)
    const more = `cd '${r.other}' && echo more > apps/web/src/i.ts && git add -A && git commit -qm more && git push -q --no-verify origin HEAD:refs/heads/handoff/hestia/more`
    const p = r.gatePush({ ...landing(r), ON_TYPECHECK: more }, ['--from', 'origin/handoff/hestia/more'])
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('was not deleted')
    expect(r.ok(r.origin, 'log', '-1', '--format=%s', 'refs/heads/handoff/hestia/more')).toBe('more')
  })
})

describe('--red-main: a fix for a red main goes first, once per machine per red, only when the statuses say red', () => {
  /** GitHub's statuses, as the tests' stand-in: one file per commit, "<context><TAB><state>[<TAB><description>]" lines. */
  const statuses = (
    r: ReturnType<typeof setup>,
    rows: Record<string, Array<[string, string] | [string, string, string]>>,
  ) => {
    const dir = join(r.T, 'statuses')
    mkdirSync(dir, { recursive: true })
    for (const [sha, list] of Object.entries(rows))
      writeFileSync(join(dir, sha), list.map((x) => x.join('\t')).join('\n'))
    return { GATE_PUSH_TEST_STATUSES: dir }
  }
  const GREEN: Array<[string, string]> = [
    ['local-ci/check', 'success'],
    ['local-ci/vitest', 'success'],
    ['report-ci/linux', 'success'],
  ]
  const tip = (r: ReturnType<typeof setup>) => {
    r.ok(r.clone, 'fetch', '-q', 'origin')
    return r.ok(r.clone, 'rev-parse', 'origin/main')
  }

  it('refuses when main is green, or its newest finished run cannot be found', () => {
    const r = setup()
    r.change(r.clone, { 'apps/web/src/b.ts': 'y\n' })
    const t = tip(r)
    for (const env of [statuses(r, { [t]: GREEN }), statuses(r, {})]) {
      const p = r.gatePush(env, ['--red-main'])
      expect(p.code).toBe(1)
      expect(p.err).toContain('--red-main: main is not red')
    }
    // and says which: green at a named commit, or no finished run at all (a fresh setup: statuses() only ever adds files)
    expect(r.gatePush(statuses(r, { [t]: GREEN }), ['--red-main']).err).toContain(
      `--red-main: main is not red: its newest finished CI run (${t.slice(0, 7)}) has no failed status`,
    )
    const u = setup()
    u.change(u.clone, { 'apps/web/src/b.ts': 'y\n' })
    expect(u.gatePush(statuses(u, {}), ['--red-main']).err).toContain(
      '--red-main: main is not red: no finished CI run on its last 20 commits',
    )
  })
})
